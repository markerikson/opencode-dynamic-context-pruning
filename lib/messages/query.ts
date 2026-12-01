import type { PluginConfig } from "../config"
import type { WithParts } from "../state"
import { isMessageWithInfo } from "./shape"

export const getLastUserMessage = (
    messages: WithParts[],
    startIndex?: number,
): WithParts | null => {
    const start = startIndex ?? messages.length - 1
    for (let i = start; i >= 0; i--) {
        const msg = messages[i]
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
            return msg
        }
    }
    return null
}

export const messageHasCompress = (message: WithParts): boolean => {
    if (!isMessageWithInfo(message)) {
        return false
    }

    if (message.info.role !== "assistant") {
        return false
    }

    const parts = Array.isArray(message.parts) ? message.parts : []
    return parts.some(
        (part) =>
            part.type === "tool" && part.tool === "compress" && part.state?.status === "completed",
    )
}

export const isIgnoredUserMessage = (message: WithParts): boolean => {
    if (!isMessageWithInfo(message)) {
        return false
    }

    if (message.info.role !== "user") {
        return false
    }

    const parts = Array.isArray(message.parts) ? message.parts : []
    if (parts.length === 0) {
        return true
    }

    for (const part of parts) {
        if (!(part as any).ignored) {
            return false
        }
    }

    return true
}

// Host-injected user-role messages (repo maps, skill text, shell output) rather than
// text the user or a parent session actually sent.
export const isSyntheticUserMessage = (message: WithParts): boolean => {
    if (!isMessageWithInfo(message) || message.info.role !== "user") {
        return false
    }

    if ((message.info as { dcpSynthetic?: unknown }).dcpSynthetic === true) {
        return true
    }

    const textParts = (Array.isArray(message.parts) ? message.parts : []).filter(
        (part) => part.type === "text" && !(part as { ignored?: unknown }).ignored,
    )
    return (
        textParts.length > 0 &&
        textParts.every((part) => (part as { synthetic?: unknown }).synthetic === true)
    )
}

const isRequestMessage = (message: WithParts): boolean =>
    isMessageWithInfo(message) &&
    message.info.role === "user" &&
    !isIgnoredUserMessage(message) &&
    !isSyntheticUserMessage(message)

export const getSubAgentPromptMessage = (
    state: { isSubAgent: boolean },
    messages: WithParts[],
): WithParts | null => (state.isSubAgent ? (messages.find(isRequestMessage) ?? null) : null)

export const getLatestRequestMessage = (messages: WithParts[]): WithParts | null =>
    messages.findLast(isRequestMessage) ?? null

export function isProtectedUserMessage(config: PluginConfig, message: WithParts): boolean {
    if (!isMessageWithInfo(message)) {
        return false
    }

    return (
        config.compress.mode === "message" &&
        config.compress.protectUserMessages &&
        message.info.role === "user" &&
        !isIgnoredUserMessage(message)
    )
}
