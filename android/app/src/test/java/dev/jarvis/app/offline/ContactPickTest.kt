package dev.jarvis.app.offline

import dev.jarvis.app.offline.ContactPick.Candidate
import dev.jarvis.app.offline.ContactPick.Pick
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ContactPickTest {
    private fun people(vararg names: String, starred: Set<String> = emptySet()) =
        names.mapIndexed { i, n -> Candidate("$i", n, n in starred, n) }

    private fun pick(q: String, vararg names: String, starred: Set<String> = emptySet()) =
        ContactPick.pick(q, people(*names, starred = starred))

    private fun assertOne(expected: String, p: Pick<String>) {
        assertTrue("expected $expected, got $p", p is Pick.One)
        assertEquals(expected, (p as Pick.One).value)
    }

    @Test
    fun twoPeopleWithTheSameFirstNameIsAQuestion() {
        val p = pick("Alex", "Alex Smith", "Alex Jones", "Sam Lee")
        assertTrue("$p", p is Pick.Ambiguous)
        assertEquals(listOf("Alex Smith", "Alex Jones"), (p as Pick.Ambiguous).names)
        assertEquals("Which one: Alex Smith or Alex Jones?", ContactPick.question(p.names))
    }

    @Test
    fun aStarOrContactOrderDoesNotSettleIt() {
        assertTrue(pick("alex", "Alex Smith", "Alex Jones", starred = setOf("Alex Jones")) is Pick.Ambiguous)
    }

    @Test
    fun theFullNamePicksOne() {
        assertOne("Alex Jones", pick("alex jones", "Alex Smith", "Alex Jones"))
        assertOne("Alex Smith", pick("Alex Smith", "Alex Smith", "Alex Jones"))
    }

    @Test
    fun anExactNameBeatsALongerOne() {
        assertOne("Alex", pick("alex", "Alex", "Alex Smith"))
    }

    @Test
    fun oneAlexIsJustAlex() {
        assertOne("Alex Smith", pick("alex", "Alex Smith", "Sam Lee"))
    }

    @Test
    fun theSamePersonSavedTwiceIsNotAQuestion() {
        val list = listOf(Candidate("alex smith|5550101", "Alex Smith", false, "a"), Candidate("alex smith|5550101", "Alex Smith", false, "b"))
        assertTrue(ContactPick.pick("alex", list) is Pick.One)
    }

    @Test
    fun familyWordsNeverReachOtherNamesByPrefix() {
        assertEquals(Pick.None, pick("mom", "Mark", "Matt", "Max", "Mason"))
        assertEquals(Pick.None, pick("dad", "Paul", "Pat", "Pablo"))
        assertEquals(Pick.None, pick("my mom", "Mark Ma"))
    }

    @Test
    fun familyWordsMatchTheirOwnContact() {
        assertOne("Mom", pick("mom", "Mark", "Mom", "Max"))
        assertOne("Mum ❤", pick("mom", "Mark", "Mum ❤"))
        assertOne("Dad cell", pick("my dad", "Paul", "Dad cell"))
        assertOne("Mama Rose", pick("mom", "Matt", "Mama Rose"))
    }

    @Test
    fun noOneCloseIsNone() {
        assertEquals(Pick.None, pick("zelda", "Alex Smith", "Sam Lee"))
    }
}
