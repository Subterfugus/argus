package dev.jarvis.app.assist

/**
 * Where the Assist sheet's reply area scrolls while a reply comes in. A widget (weather, a stock) is drawn above the
 * reply's words, and the area is short, so the words could sit below it out of view. The words are brought fully
 * into view, keeping as much of what's above them as fits; words taller than the area are shown from their start.
 */
object ReplyFollow {
    /**
     * @param textTop top of the reply's words in the scrolled content, px
     * @param textBottom bottom of the reply's words, px
     * @param viewport height of the visible area, px
     * @param max the scroll's largest value
     * @param margin room left above/below the words, px
     */
    fun target(textTop: Int, textBottom: Int, viewport: Int, max: Int, margin: Int): Int {
        if (viewport <= 0 || max <= 0) return 0
        val startOfWords = (textTop - margin).coerceAtLeast(0)
        val wordsEndInView = (textBottom + margin - viewport).coerceAtLeast(0)
        return minOf(wordsEndInView, startOfWords).coerceIn(0, max)
    }
}
