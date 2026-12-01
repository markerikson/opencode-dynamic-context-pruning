import type { SessionState, WithParts } from "./state"
import { getSubAgentPromptMessage, isIgnoredUserMessage } from "./messages/query"

const MESSAGE_REF_REGEX = /^m(\d{4})$/
const BLOCK_REF_REGEX = /^b([1-9]\d*)$/
// Compact parsing is lenient: models often drop one or both "@" markers or reuse the
// xml-style "m0004"/"b1" forms. The canonical ref is rebuilt from the parsed number.
const COMPACT_MESSAGE_REGEX = /^@?m?0*([1-9]\d*)@?$/
const COMPACT_BLOCK_REGEX = /^@?b0*([1-9]\d*)@?$/
const WRAPPING_CHARS_REGEX = /^[\s`'"([]+|[\s`'")\]]+$/g
const MESSAGE_ID_TAG_NAME = "dcp-message-id"

export type IdFormat = "xml" | "compact"

const MESSAGE_REF_WIDTH = 4
const MESSAGE_REF_MIN_INDEX = 1
export const MESSAGE_REF_MAX_INDEX = 9999

export type ParsedBoundaryId =
    | {
          kind: "message"
          ref: string
          index: number
      }
    | {
          kind: "compressed-block"
          ref: string
          blockId: number
      }

export function formatMessageRef(index: number, format: IdFormat = "xml"): string {
    const max = format === "compact" ? Number.MAX_SAFE_INTEGER : MESSAGE_REF_MAX_INDEX
    if (!Number.isSafeInteger(index) || index < MESSAGE_REF_MIN_INDEX || index > max) {
        throw new Error(`Message ID index out of bounds: ${index}. Supported range is 1-${max}.`)
    }
    return format === "compact"
        ? `@${index}@`
        : `m${index.toString().padStart(MESSAGE_REF_WIDTH, "0")}`
}

export function formatBlockRef(blockId: number, format: IdFormat = "xml"): string {
    if (!Number.isInteger(blockId) || blockId < 1) {
        throw new Error(`Invalid block ID: ${blockId}`)
    }
    return format === "compact" ? `@b${blockId}@` : `b${blockId}`
}

function normalizeRef(ref: string, format: IdFormat): string {
    const normalized = ref.trim().toLowerCase()
    return format === "compact" ? normalized.replace(WRAPPING_CHARS_REGEX, "") : normalized
}

export function parseMessageRef(ref: string, format: IdFormat = "xml"): number | null {
    const normalized = normalizeRef(ref, format)
    const match = normalized.match(format === "compact" ? COMPACT_MESSAGE_REGEX : MESSAGE_REF_REGEX)
    if (!match) {
        return null
    }
    const index = Number.parseInt(match[1], 10)
    if (!Number.isSafeInteger(index)) {
        return null
    }
    const max = format === "compact" ? Number.MAX_SAFE_INTEGER : MESSAGE_REF_MAX_INDEX
    if (index < MESSAGE_REF_MIN_INDEX || index > max) {
        return null
    }
    return index
}

export function parseBlockRef(ref: string, format: IdFormat = "xml"): number | null {
    const normalized = normalizeRef(ref, format)
    const match = normalized.match(format === "compact" ? COMPACT_BLOCK_REGEX : BLOCK_REF_REGEX)
    if (!match) {
        return null
    }
    const id = Number.parseInt(match[1], 10)
    return Number.isSafeInteger(id) ? id : null
}

export function parseBoundaryId(id: string, format: IdFormat = "xml"): ParsedBoundaryId | null {
    const normalized = id.trim().toLowerCase()
    const messageIndex = parseMessageRef(normalized, format)
    if (messageIndex !== null) {
        return {
            kind: "message",
            ref: formatMessageRef(messageIndex, format),
            index: messageIndex,
        }
    }

    const blockId = parseBlockRef(normalized, format)
    if (blockId !== null) {
        return {
            kind: "compressed-block",
            ref: formatBlockRef(blockId, format),
            blockId,
        }
    }

    return null
}

function escapeXmlAttribute(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
}

export function formatMessageIdTag(
    ref: string,
    attributes?: Record<string, string | undefined>,
    format: IdFormat = "xml",
): string {
    if (format === "compact") {
        if (ref === "BLOCKED") return "\n@blocked@"
        const priority = attributes?.priority
        return `\n${ref}${priority ? ` [${priority}]` : ""}`
    }
    const serializedAttributes = Object.entries(attributes || {})
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => {
            if (name.trim().length === 0 || typeof value !== "string" || value.length === 0) {
                return ""
            }

            return ` ${name}="${escapeXmlAttribute(value)}"`
        })
        .join("")

    return `\n<${MESSAGE_ID_TAG_NAME}${serializedAttributes}>${ref}</${MESSAGE_ID_TAG_NAME}>`
}

export function assignMessageRefs(state: SessionState, messages: WithParts[]): number {
    let assigned = 0
    // The subagent's task prompt gets no ID so it can never be a range boundary. Hosts can
    // inject synthetic messages (such as a repo map) ahead of it, so skip past those.
    const subAgentPromptId = getSubAgentPromptMessage(state, messages)?.info.id

    for (const message of messages) {
        if (isIgnoredUserMessage(message)) {
            continue
        }

        if (subAgentPromptId !== undefined && message.info.id === subAgentPromptId) {
            const staleRef = state.messageIds.byRawId.get(subAgentPromptId)
            if (staleRef) {
                state.messageIds.byRawId.delete(subAgentPromptId)
                if (state.messageIds.byRef.get(staleRef) === subAgentPromptId) {
                    state.messageIds.byRef.delete(staleRef)
                }
            }
            continue
        }

        const rawMessageId = message.info.id
        if (typeof rawMessageId !== "string" || rawMessageId.length === 0) {
            continue
        }

        const existingRef = state.messageIds.byRawId.get(rawMessageId)
        if (existingRef) {
            if (state.messageIds.byRef.get(existingRef) !== rawMessageId) {
                state.messageIds.byRef.set(existingRef, rawMessageId)
            }
            continue
        }

        const ref = allocateNextMessageRef(state)
        state.messageIds.byRawId.set(rawMessageId, ref)
        state.messageIds.byRef.set(ref, rawMessageId)
        assigned++
    }

    return assigned
}

function allocateNextMessageRef(state: SessionState): string {
    let candidate = Number.isInteger(state.messageIds.nextRef)
        ? Math.max(MESSAGE_REF_MIN_INDEX, state.messageIds.nextRef)
        : MESSAGE_REF_MIN_INDEX

    const max = state.idFormat === "compact" ? Number.MAX_SAFE_INTEGER : MESSAGE_REF_MAX_INDEX
    while (candidate <= max) {
        const ref = formatMessageRef(candidate, state.idFormat)
        if (!state.messageIds.byRef.has(ref)) {
            state.messageIds.nextRef = candidate + 1
            return ref
        }
        candidate++
    }

    throw new Error(
        `Message ID alias capacity exceeded. Cannot allocate more than ${formatMessageRef(max, state.idFormat)} aliases in this session.`,
    )
}
