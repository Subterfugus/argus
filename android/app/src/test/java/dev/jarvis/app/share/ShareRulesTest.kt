package dev.jarvis.app.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareRulesTest {
    private data class F(override val name: String, override val mime: String, override val size: Long) : FileMeta

    private fun file(name: String, mime: String, size: Long = 1_000) = F(name, mime, size)

    @Test
    fun onlyOtherAppsContentUris() {
        val me = "dev.jarvis.app"
        assertTrue(ShareRules.isShareableUri("content", "com.android.providers.media.documents", me))
        assertTrue(ShareRules.isShareableUri("content", "media", me))
        assertFalse(ShareRules.isShareableUri("file", null, me))
        assertFalse(ShareRules.isShareableUri("FILE", "", me))
        assertFalse(ShareRules.isShareableUri("content", "dev.jarvis.app.fileprovider", me))
        assertFalse(ShareRules.isShareableUri("content", "dev.jarvis.app", me))
        assertFalse(ShareRules.isShareableUri("content", null, me))
        assertFalse(ShareRules.isShareableUri("http", "example.com", me))
    }

    @Test
    fun linkDetection() {
        assertEquals("https://example.com/a?b=1", ShareRules.linkIn("Look at this https://example.com/a?b=1."))
        assertNull(ShareRules.linkIn("no link here"))
        assertEquals("nytimes.com", ShareRules.hostOf("https://www.nytimes.com/2026/11/18/x.html"))
        assertTrue(ShareRules.isLinkShare("https://youtu.be/abc"))
        assertTrue(ShareRules.isLinkShare("Great talk on memory https://youtu.be/abc"))
        assertFalse(ShareRules.isLinkShare("x".repeat(300) + " https://a.com"))
    }

    @Test
    fun messageText() {
        val link = SharedContent("https://a.com/post", "A post title", emptyList())
        assertEquals("Summarise this.\n\nA post title\nhttps://a.com/post", ShareRules.messageText("Summarise this.", link))
        val plain = SharedContent("Meeting moved to 3pm", "", emptyList())
        assertEquals("Meeting moved to 3pm", ShareRules.messageText("  ", plain))
        val filesOnly = SharedContent("", "", emptyList())
        assertEquals("Save this", ShareRules.messageText("Save this", filesOnly))
    }

    @Test
    fun mimeResolution() {
        assertEquals("application/pdf", ShareRules.resolveMime("application/octet-stream", "notes.PDF"))
        assertEquals("application/vnd.openxmlformats-officedocument.wordprocessingml.document", ShareRules.resolveMime(null, "essay.docx"))
        assertEquals("image/png", ShareRules.resolveMime("image/png", "x"))
        assertEquals("image/jpeg", ShareRules.resolveMime("image/*", "pic.jpg"))
        assertTrue(ShareRules.isSupported("text/csv"))
        assertTrue(ShareRules.isSupported("application/vnd.ms-excel"))
        assertFalse(ShareRules.isSupported("video/mp4"))
        assertFalse(ShareRules.isSupported("application/zip"))
    }

    @Test
    fun screening() {
        val files = listOf(
            file("a.pdf", "application/pdf"),
            file("clip.mp4", "video/mp4"),
            file("huge.pdf", "application/pdf", 25L * 1024 * 1024),
            file("big-photo.jpg", "image/jpeg", 40L * 1024 * 1024), // images are downscaled, so size doesn't matter
            file("b.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            file("c.txt", "text/plain"),
            file("d.csv", "text/csv"),
            file("e.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        )
        val (ok, problems) = ShareRules.screen(files)
        assertEquals(listOf("a.pdf", "big-photo.jpg", "b.docx", "c.txt", "d.csv"), ok.map { it.name })
        assertTrue(problems.any { it.contains("clip.mp4") })
        assertTrue(problems.any { it.contains("huge.pdf") && it.contains("20 MB") })
        assertTrue(problems.any { it.contains("5 files") && it.contains("1 was left out") })
    }

    @Test
    fun encodedSize() {
        assertEquals(4L, ShareRules.encodedSize(3))
        assertEquals(8L, ShareRules.encodedSize(4))
        assertTrue(ShareRules.encodedSize(11L * 1024 * 1024) < ShareRules.MAX_ENCODED_TOTAL)
    }
}
