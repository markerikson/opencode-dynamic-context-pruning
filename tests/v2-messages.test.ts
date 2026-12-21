import assert from "node:assert/strict"
import test from "node:test"
import type { Message } from "@opencode/ai/schema/messages"
import { history, project } from "../lib/v2/messages"
import { isSyntheticUserMessage } from "../lib/messages/query"
import { createSessionState, type CompressionBlock } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import { injectCompressNudges, injectMessageIds, prune } from "../lib/messages"
import type { RuntimePrompts } from "../lib/prompts/store"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const session = {
    id: "ses_test",
    agent: "build",
    model: { id: "test", providerID: "test" },
} as Parameters<typeof project>[2]
const config = {
    compress: { mode: "range", permission: "allow", protectUserMessages: false },
} as PluginConfig
const logger = new Logger(false)
function transcript(): Message[] {
    return [
        {
            role: "system",
            content: [{ type: "compaction", provider: "test", encrypted: "opaque-checkpoint" }],
        },
        {
            id: "msg_user",
            role: "user",
            content: [
                { type: "media", mediaType: "image/png", data: new Uint8Array([0, 255]) },
                { type: "text", text: "Inspect this", cache: { type: "ephemeral" } },
            ],
        },
        {
            id: "msg_assistant",
            role: "assistant",
            metadata: { host: true },
            content: [
                {
                    type: "reasoning",
                    text: "Reasoning",
                    encrypted: "signed-reasoning",
                    providerMetadata: { test: { signature: "original" } },
                },
                {
                    type: "tool-call",
                    id: "call_one",
                    name: "read",
                    input: { path: "one" },
                    providerMetadata: { test: { itemId: "fc_original" } },
                },
                { type: "tool-call", id: "call_two", name: "read", input: { path: "two" } },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_one",
                    name: "read",
                    result: { type: "text", value: "Original output" },
                    providerMetadata: { test: { replay: true } },
                },
                {
                    type: "tool-result",
                    id: "call_two",
                    name: "read",
                    result: {
                        type: "content",
                        value: [
                            { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
                        ],
                    },
                },
            ],
        },
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
}

function entries(messages: Message[]) {
    return messages
        .filter((message) => message.id)
        .map((message) => ({
            id: message.id,
            type: message.role,
            time: { created: 1 },
            agent: "build",
            model: session.model,
            content: [],
            text: "",
        })) as Parameters<typeof project>[1]
}

test("V2 projection preserves all native content without edits", () => {
    const messages = transcript()
    assert.deepEqual(project(messages, entries(messages), session).restore(), messages)
})

test("V2 ID injection preserves signatures, media and tool pairing", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()
    assert.deepEqual(restored[0], native[0])
    assert.equal(restored[1]!.content[0], native[1]!.content[0])
    assert.equal(restored[2]!.content[0], native[2]!.content[0])
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.match(JSON.stringify(restored[3]!.content[0]), /@2@/)
    assert.doesNotMatch(JSON.stringify(restored), /dcp-message-id|m0002/)
    assert.ok(!JSON.stringify(native).includes("@2@"), "native input must not be mutated")
})

const nudgeConfig = {
    compress: {
        mode: "range",
        permission: "allow",
        minContextLimit: 0,
        maxContextLimit: 1,
        nudgeFrequency: 10,
        summaryBuffer: false,
    },
} as PluginConfig
const nudgePrompts = {
    contextLimitNudge: "<dcp-system-reminder>\nCOMPRESS_NOW\n</dcp-system-reminder>",
    turnNudge: "",
    iterationNudge: "",
} as RuntimePrompts

function nudged(native: Message[], state = createSessionState("compact")) {
    const history = entries(native).map((entry) => ({
        ...entry,
        tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })) as Parameters<typeof project>[1]
    const view = project(native, history, session)
    injectCompressNudges(
        state,
        nudgeConfig,
        logger,
        view.messages,
        nudgePrompts,
        undefined,
        true,
        "after-tools",
    )
    return view.restore()
}

test("V2 sends a mid-loop nudge as a system message after the tool results", () => {
    const native = transcript().slice(0, 4)
    const restored = nudged(native)
    assert.deepEqual(restored.slice(0, 4), native, "tool results must stay untouched")
    assert.equal(restored.length, 5)
    assert.equal(restored[4]!.role, "system")
    const text = restored[4]!.content.map((part) => (part.type === "text" ? part.text : "")).join()
    assert.match(text, /^DCP context reminder: COMPRESS_NOW/)
    assert.doesNotMatch(text, /system-reminder/, "providers escape tags in system messages")
})

test("V2 puts the nudge after the last result when results are in separate messages", () => {
    const native = transcript().slice(0, 4)
    const results = native.pop()!
    for (const part of results.content) native.push({ ...results, content: [part] } as Message)
    const restored = nudged(native)
    assert.deepEqual(
        restored.map((message) => message.role),
        ["system", "user", "assistant", "tool", "tool", "system"],
    )
})

test("V2 repeats an earlier nudge at the same position on later requests", () => {
    const state = createSessionState("compact")
    const first = nudged(transcript().slice(0, 4), state)
    const later = nudged(transcript(), state)
    assert.equal(first.at(-1)?.role, "system")
    assert.deepEqual(later.slice(0, first.length), first)
    assert.equal(later.length, first.length + 1)
})

test("V2 does not split a tool call from a missing result with a nudge", () => {
    const native = transcript().slice(0, 4)
    native[3] = { ...native[3], content: native[3]!.content.slice(0, 1) } as Message
    assert.deepEqual(nudged(native), native)
})

test("V2 tool pruning replaces only marked results", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.tools.set("call_one", 100)
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.match(JSON.stringify(restored[3]!.content[0]), /Output removed/)
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.deepEqual(restored[2], native[2])
})

test("V2 compression removes the assistant and its ID-less results together", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.deepEqual(restored, [native[0], native[1], native[4]])
})

test("V2 leaves non-durable plugin messages and checkpoint tool results intact", () => {
    const native = transcript()
    const view = project(native, [], session)
    assert.equal(view.messages.length, 0, "unselectable messages must not receive DCP IDs")
    assert.deepEqual(view.restore(), native)
})

test("V2 inserts summaries after native checkpoints without an ordinary user message", () => {
    const native = transcript().filter((message) => message.role !== "user")
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.activeByAnchorMessageId.set("msg_assistant", 1)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg_assistant",
        summary: "CHECKPOINT_SUMMARY",
    } as CompressionBlock)
    prune(state, logger, config, view.messages, view.summaryBase)
    const restored = view.restore()
    assert.equal(restored.length, 2)
    assert.deepEqual(restored[0], native[0])
    assert.deepEqual(restored[1]?.content, [{ type: "text", text: "CHECKPOINT_SUMMARY" }])
})

test("history marks host-injected user-role entries as synthetic", () => {
    const entries = [
        { id: "msg_map", type: "synthetic", text: "Structural map of Repo", time: { created: 1 } },
        { id: "msg_prompt", type: "user", text: "Audit the loader", time: { created: 2 } },
    ] as unknown as Parameters<typeof history>[0]
    const messages = history(entries, session as unknown as Parameters<typeof history>[1])

    assert.deepEqual(
        messages.map((message) => isSyntheticUserMessage(message)),
        [true, false],
    )
})
