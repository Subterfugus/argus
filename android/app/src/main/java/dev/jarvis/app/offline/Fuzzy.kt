package dev.jarvis.app.offline

import java.text.Normalizer
import java.util.Locale

/** Small, dependency-free fuzzy matcher for app labels and contact names. */
object Fuzzy {
    private val MARKS = Regex("\\p{InCombiningDiacriticalMarks}+")
    private val NON_ALNUM = Regex("[^a-z0-9]+")

    fun normalize(s: String): String =
        Normalizer.normalize(s.lowercase(Locale.ROOT), Normalizer.Form.NFD)
            .replace(MARKS, "")
            .replace("&", " and ")
            .replace(NON_ALNUM, " ")
            .trim()

    /** 0..1 similarity of [query] against [candidate]; 1 = exact (normalized). */
    fun score(query: String, candidate: String): Double {
        val q = normalize(query)
        val c = normalize(candidate)
        if (q.isEmpty() || c.isEmpty()) return 0.0
        if (q == c) return 1.0
        val qc = q.replace(" ", "")
        val cc = c.replace(" ", "")
        if (qc == cc) return 0.98
        val cWords = c.split(' ')
        val qWords = q.split(' ')
        if (cWords.first() == q) return 0.95 // "spotify" vs "spotify music"
        if (c.startsWith("$q ")) return 0.93
        if (cWords.any { it == q }) return 0.9 // "maps" vs "google maps"
        if (cc.startsWith(qc) && qc.length >= 3) return 0.85 + 0.1 * qc.length / cc.length
        if (qWords.all { qw -> cWords.any { it.startsWith(qw) } }) return 0.82
        if (cc.contains(qc) && qc.length >= 4) return 0.78
        // Initials: "gm" → "google maps"
        if (qc.length in 2..4 && cWords.size >= qc.length && cWords.joinToString("") { it.take(1) } == qc) return 0.75
        val sim = 1.0 - levenshtein(qc, cc).toDouble() / maxOf(qc.length, cc.length)
        val wordSim = cWords.maxOf { 1.0 - levenshtein(qc, it).toDouble() / maxOf(qc.length, it.length) }
        return maxOf(sim, wordSim * 0.95) * 0.8
    }

    fun <T> best(query: String, items: List<T>, minScore: Double = 0.62, label: (T) -> String): Pair<T, Double>? =
        items.asSequence()
            .map { it to score(query, label(it)) }
            .filter { it.second >= minScore }
            .maxByOrNull { it.second }

    fun levenshtein(a: String, b: String): Int {
        if (a == b) return 0
        if (a.isEmpty()) return b.length
        if (b.isEmpty()) return a.length
        var prev = IntArray(b.length + 1) { it }
        var cur = IntArray(b.length + 1)
        for (i in 1..a.length) {
            cur[0] = i
            for (j in 1..b.length) {
                val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                cur[j] = minOf(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
            }
            val t = prev
            prev = cur
            cur = t
        }
        return prev[b.length]
    }

    /**
     * Words people use for family members, mapped to likely contact-name variants. [ContactPick] matches these
     * only as whole words (no two-letter "ma"/"pa": they're surnames too).
     */
    val RELATIONS: Map<String, List<String>> = mapOf(
        "mom" to listOf("mom", "mum", "mother", "mommy", "mummy", "mama"),
        "mum" to listOf("mum", "mom", "mother", "mummy", "mommy", "mama"),
        "mother" to listOf("mother", "mom", "mum"),
        "dad" to listOf("dad", "father", "daddy", "papa", "pops"),
        "father" to listOf("father", "dad", "papa"),
        "grandma" to listOf("grandma", "granny", "nana", "grandmother", "gran"),
        "grandpa" to listOf("grandpa", "grandad", "granddad", "grandfather", "pop"),
        "wife" to listOf("wife", "wifey"),
        "husband" to listOf("husband", "hubby"),
        "brother" to listOf("brother", "bro"),
        "sister" to listOf("sister", "sis"),
    )
}
