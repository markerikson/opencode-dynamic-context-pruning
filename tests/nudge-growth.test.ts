import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { injectCompressNudges } from "../lib/messages/inject/inject"
import type { RuntimePrompts } from "../lib/prompts/store"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"

const config = {
    compress: {
        permission: "allow",
        mode: "range",
        minContextLimit: 100_000,
        maxContextLimit: 150_000,
        nudgeFrequency: 10,
        nudgeGrowthTokens: 20_000,
        iterationNudgeThreshold: 15,
        nudgeForce: "strong",
        summaryBuffer: false,
    },
} as PluginConfig
const prompts = {
    contextLimitNudge: "CONTEXT_LIMIT",
    turnNudge: "TURN",
    iterationNudge: "ITERATION",
} as RuntimePrompts

function user(id: string): WithParts {
    return {
        info: {
            id,
            role: "user",
            time: { created: 1 },
            model: { providerID: "lab", modelID: "model" },
        },
        parts: [{ type: "text", text: "Question" }],
    } as unknown as WithParts
}

function assistant(id: string, context: number): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            time: { created: 1 },
            tokens: { input: context, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
            {
                type: "tool",
                tool: "read",
                callID: id,
                state: { status: "completed", input: {}, output: "contents" },
            },
        ],
    } as unknown as WithParts
}

function request(state: SessionState, messages: WithParts[]): string[] {
    const sent = structuredClone(messages)
    injectCompressNudges(state, config, new Logger(false), sent, prompts)
    return sent
        .filter((message) => /CONTEXT_LIMIT|TURN|ITERATION/.test(JSON.stringify(message.parts)))
        .map((message) => message.info.id)
}

test("an ignored context-limit nudge repeats after enough context growth", () => {
    const state = createSessionState("compact")
    const messages = [user("u1"), assistant("a1", 151_000)]
    assert.deepEqual(request(state, messages), ["a1"])

    messages.push(assistant("a2", 165_000))
    assert.deepEqual(request(state, messages), ["a1"])

    messages.push(assistant("a3", 172_000))
    assert.deepEqual(request(state, messages), ["a1", "a3"])
})

test("an ignored context-limit nudge still repeats by message count without growth", () => {
    const state = createSessionState("compact")
    const messages = [user("u1"), assistant("a0", 151_000)]
    request(state, messages)
    for (let i = 1; i <= 9; i++) messages.push(assistant(`a${i}`, 151_000 + i))
    assert.deepEqual(request(state, messages), ["a0"])

    messages.push(assistant("a10", 151_010))
    assert.deepEqual(request(state, messages), ["a0", "a10"])
})

test("user messages between the limits get a nudge only after enough growth", () => {
    const state = createSessionState("compact")
    const messages = [user("u1"), assistant("a1", 101_000), user("u2")]
    assert.deepEqual(request(state, messages), ["u2"])

    messages.push(assistant("a2", 110_000), user("u3"))
    assert.deepEqual(request(state, messages), ["u2"])

    messages.push(assistant("a3", 122_000), user("u4"))
    assert.deepEqual(request(state, messages), ["u2", "u4"])
})
