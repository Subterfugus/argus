package dev.jarvis.app.offline

/**
 * Picks the contact a spoken name means, or says it can't tell. Pure.
 *
 * Family words ("mom", "dad", "my sister") only match a contact with that word in its name: "mom" never
 * reaches Mark or Max through a two-letter prefix. When two different people score about the same ("Alex"
 * with Alex Smith and Alex Jones), the answer is [Pick.Ambiguous] and nothing should be done until the user
 * says which.
 */
object ContactPick {
    /** One person (all their numbers share [key]). */
    data class Candidate<T>(val key: String, val name: String, val starred: Boolean, val value: T)

    sealed interface Pick<out T> {
        data class One<T>(val value: T, val name: String, val score: Double) : Pick<T>
        data class Ambiguous(val names: List<String>) : Pick<Nothing>
        data object None : Pick<Nothing>
    }

    const val MIN_SCORE = 0.66
    /** Two people this close are too close to choose between. */
    const val MARGIN = 0.04

    fun <T> pick(query: String, candidates: List<Candidate<T>>): Pick<T> {
        val q = Fuzzy.normalize(query).removePrefix("my ")
        if (q.isEmpty()) return Pick.None
        val scored = candidates.mapNotNull { c ->
            val s = score(q, c.name)
            if (s < MIN_SCORE) null else Triple(c, s + if (c.starred) 0.01 else 0.0, s)
        }.sortedByDescending { it.second }
        if (scored.isEmpty()) return Pick.None
        val best = scored.first()
        // Different people close to the best (the same person listed twice under one name and number isn't).
        val rivals = scored.drop(1).filter { it.third >= best.third - MARGIN && it.first.key != best.first.key }
        if (rivals.isNotEmpty()) {
            val names = (listOf(best) + rivals).map { it.first.name }.distinct()
            // Same name on two cards: still two different numbers, so still ask.
            return Pick.Ambiguous(if (names.size > 1) names.take(4) else listOf(best.first.name))
        }
        return Pick.One(best.first.value, best.first.name, best.second)
    }

    /** How well a spoken name fits [name], 0..1: family words by whole word only, anything else by [Fuzzy.score]. */
    fun score(query: String, name: String): Double {
        val q = Fuzzy.normalize(query).removePrefix("my ")
        val family = Fuzzy.RELATIONS[q] ?: return Fuzzy.score(q, name)
        return familyScore(family, name)
    }

    /** A family word matches only a whole word of the contact's name ("Mom", "Mom cell", "Mama Rose"). */
    private fun familyScore(variants: List<String>, name: String): Double {
        val words = Fuzzy.normalize(name).split(' ')
        val n = words.joinToString(" ")
        return when {
            variants.any { it == n } -> 1.0
            variants.first().let { v -> words.any { it == v } } -> 0.95
            variants.any { v -> words.any { it == v } } -> 0.9
            else -> 0.0
        }
    }

    /** "Which one: Alex Smith or Alex Jones?" */
    fun question(names: List<String>): String = when (names.size) {
        0 -> "Which one?"
        1 -> "There's more than one ${names[0]} in your contacts. Which number?"
        else -> "Which one: ${names.dropLast(1).joinToString(", ")} or ${names.last()}?"
    }
}
