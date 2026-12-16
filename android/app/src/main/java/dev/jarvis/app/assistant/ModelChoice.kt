package dev.jarvis.app.assistant

import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.ProviderInfo
import dev.jarvis.app.net.Settings

/**
 * Which model answers, as the PC decides it (core/src/model-choice.ts): a chat someone picked a model for
 * keeps it (pinned); any other chat follows the PC's default (Settings.provider/model). A new chat from
 * this phone starts on the phone's pick ([pickProvider]/[pickModel]) if there is one, else the default.
 */
object ModelChoice {
    data class Choice(val provider: String?, val model: String, val followsDefault: Boolean)

    /** The model for the next message: in [conversation] when continuing one, else a new chat. */
    fun next(conversation: ConversationSummary?, settings: Settings?, pickProvider: String?, pickModel: String?): Choice {
        val default = Choice(settings?.provider, settings?.model.orEmpty(), followsDefault = true)
        return when {
            // pinned == null: a PC before 1.5, which reports the chat's own model.
            conversation != null && conversation.pinned != false -> Choice(conversation.provider, conversation.model, followsDefault = false)
            conversation != null -> default
            pickModel != null -> Choice(pickProvider, pickModel, followsDefault = false)
            else -> default
        }
    }

    /** A model's display name ("" model = the provider's first model). */
    fun label(providers: List<ProviderInfo>, provider: String?, model: String): String {
        val p = providers.firstOrNull { it.id == provider }
        if (model.isBlank()) return p?.models?.firstOrNull()?.label ?: p?.label ?: "Model"
        val byProvider = p?.models?.firstOrNull { it.id == model }
        return byProvider?.label ?: providers.flatMap { it.models }.firstOrNull { it.id == model }?.label ?: model
    }
}
