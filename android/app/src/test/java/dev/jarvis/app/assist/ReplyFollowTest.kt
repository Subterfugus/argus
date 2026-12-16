package dev.jarvis.app.assist

import org.junit.Assert.assertEquals
import org.junit.Test

class ReplyFollowTest {
    // A 360 px area, 8 px margin.
    @Test fun nothingToScrollStaysAtTheTop() {
        assertEquals(0, ReplyFollow.target(textTop = 100, textBottom = 200, viewport = 360, max = 0, margin = 8))
    }

    @Test fun wordsBelowAWidgetComeIntoViewKeepingTheWidgetAsFarAsItFits() {
        // Ask 0-40, weather card 56-456, words 472-560: scroll so the words' end (plus margin) is the area's bottom.
        assertEquals(560 + 8 - 360, ReplyFollow.target(textTop = 472, textBottom = 560, viewport = 360, max = 400, margin = 8))
    }

    @Test fun wordsTallerThanTheAreaAreShownFromTheirStart() {
        assertEquals(472 - 8, ReplyFollow.target(textTop = 472, textBottom = 1200, viewport = 360, max = 900, margin = 8))
    }

    @Test fun wordsAlreadyInViewDontScroll() {
        assertEquals(0, ReplyFollow.target(textTop = 60, textBottom = 200, viewport = 360, max = 50, margin = 8))
    }

    @Test fun neverPastTheEnd() {
        assertEquals(120, ReplyFollow.target(textTop = 472, textBottom = 560, viewport = 360, max = 120, margin = 8))
    }
}
