package dev.jarvis.app.tools

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract.CommonDataKinds.Phone
import dev.jarvis.app.offline.ContactPick

data class ContactMatch(val name: String, val number: String, val kind: String, val score: Double) {
    val display: String get() = if (name == number) number else "$name · $kind"

    /** Who it went to, as the user and the model should see it: "Alex Smith (mobile, +1 555 0101)". */
    val described: String get() = if (name == number || kind == "number") number else "$name ($kind, $number)"
}

/** What a spoken name resolved to. */
sealed interface ContactLookup {
    data class Found(val match: ContactMatch) : ContactLookup
    /** Two or more people fit about equally well: ask, don't act. */
    data class Ambiguous(val names: List<String>) : ContactLookup {
        val question: String get() = ContactPick.question(names)
    }
    data object NotFound : ContactLookup
}

/** Resolves spoken names ("mom", "alex", "my wife") to a phone number. */
class ContactBook(private val ctx: Context) {
    fun hasPermission(): Boolean =
        ctx.checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED

    private data class Row(val contactId: Long, val name: String, val number: String, val type: Int, val label: String?, val primary: Boolean, val starred: Boolean)

    fun looksLikeNumber(s: String): Boolean {
        val digits = s.count { it.isDigit() }
        return digits >= 3 && s.all { it.isDigit() || it in " +-().#*" }
    }

    /** Only a clear match (null when no one, or more than one person, fits). */
    fun find(query: String): ContactMatch? = (lookup(query) as? ContactLookup.Found)?.match

    fun lookup(query: String): ContactLookup {
        val q = query.trim()
        if (looksLikeNumber(q)) return ContactLookup.Found(ContactMatch(q, q.filter { it.isDigit() || it == '+' || it == '#' || it == '*' }, "number", 1.0))
        if (!hasPermission()) return ContactLookup.NotFound
        val rows = query()
        if (rows.isEmpty()) return ContactLookup.NotFound
        val candidates = rows.groupBy { it.contactId }.values.map { group ->
            val row = group.sortedWith(
                compareByDescending<Row> { it.primary }
                    .thenByDescending { it.type == Phone.TYPE_MOBILE }
                    .thenByDescending { it.type == Phone.TYPE_MAIN },
            ).first()
            // The same person saved twice (same name, same number) is one candidate, not a question.
            val key = row.name.lowercase() + "|" + row.number.filter { it.isDigit() }.takeLast(9)
            ContactPick.Candidate(key, row.name, group.any { it.starred }, row)
        }
        return when (val p = ContactPick.pick(q, candidates)) {
            is ContactPick.Pick.One -> {
                val row = p.value
                val kind = Phone.getTypeLabel(ctx.resources, row.type, row.label).toString().lowercase()
                ContactLookup.Found(ContactMatch(row.name, row.number, kind, p.score))
            }
            is ContactPick.Pick.Ambiguous -> ContactLookup.Ambiguous(p.names)
            ContactPick.Pick.None -> ContactLookup.NotFound
        }
    }

    private fun query(): List<Row> {
        val out = ArrayList<Row>()
        val projection = arrayOf(
            Phone.CONTACT_ID, Phone.DISPLAY_NAME_PRIMARY, Phone.NUMBER, Phone.TYPE, Phone.LABEL,
            Phone.IS_SUPER_PRIMARY, Phone.STARRED,
        )
        runCatching {
            ctx.contentResolver.query(Phone.CONTENT_URI, projection, null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    val name = c.getString(1) ?: continue
                    val number = c.getString(2) ?: continue
                    out += Row(c.getLong(0), name, number, c.getInt(3), c.getString(4), c.getInt(5) != 0, c.getInt(6) != 0)
                }
            }
        }
        return out
    }
}
