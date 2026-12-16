package dev.jarvis.app.assistant

import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.ModelInfo
import dev.jarvis.app.net.ProviderInfo
import dev.jarvis.app.net.Settings
import org.junit.Assert.assertEquals
import org.junit.Test

class ModelChoiceTest {
    private val settings = Settings(provider = "claude", model = "claude-opus-5-5")
    private val providers = listOf(
        ProviderInfo("claude", "Claude Code", true, models = listOf(ModelInfo("claude-opus-5-5", "Claude Opus 5.5"), ModelInfo("claude-haiku-5-5", "Claude Haiku 5.5"))),
        ProviderInfo("codex", "Codex", true, models = listOf(ModelInfo("gpt-6.2-sol", "GPT-6.2 Sol"))),
    )

    @Test
    fun pinnedChatKeepsItsModel() {
        val c = ConversationSummary(id = "cv", provider = "codex", model = "gpt-6.2-sol", pinned = true)
        assertEquals(ModelChoice.Choice("codex", "gpt-6.2-sol", false), ModelChoice.next(c, settings, "claude", "claude-haiku-5-5"))
    }

    @Test
    fun unpinnedChatFollowsTheDefaultNotThePhonePick() {
        val c = ConversationSummary(id = "cv", provider = "codex", model = "gpt-6.2-sol", pinned = false)
        assertEquals(ModelChoice.Choice("claude", "claude-opus-5-5", true), ModelChoice.next(c, settings, "claude", "claude-haiku-5-5"))
    }

    @Test
    fun olderPcReportsTheChatsOwnModel() {
        val c = ConversationSummary(id = "cv", provider = "codex", model = "gpt-6.2-sol")
        assertEquals("gpt-6.2-sol", ModelChoice.next(c, settings, null, null).model)
    }

    @Test
    fun newChatUsesThePhonePickElseTheDefault() {
        assertEquals(ModelChoice.Choice("claude", "claude-haiku-5-5", false), ModelChoice.next(null, settings, "claude", "claude-haiku-5-5"))
        assertEquals(ModelChoice.Choice("claude", "claude-opus-5-5", true), ModelChoice.next(null, settings, null, null))
    }

    @Test
    fun labels() {
        assertEquals("Claude Haiku 5.5", ModelChoice.label(providers, "claude", "claude-haiku-5-5"))
        assertEquals("GPT-6.2 Sol", ModelChoice.label(providers, "codex", ""))
        assertEquals("GPT-6.2 Sol", ModelChoice.label(providers, null, "gpt-6.2-sol"))
        assertEquals("mystery-1", ModelChoice.label(providers, "claude", "mystery-1"))
    }
}
