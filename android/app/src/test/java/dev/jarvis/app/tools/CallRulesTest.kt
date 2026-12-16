package dev.jarvis.app.tools

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class CallRulesTest {
    @Test fun ordinaryNumbersAreAllowed() {
        assertNull(CallRules.blockReason("+13125552368"))
        assertNull(CallRules.blockReason("(312) 555-2368"))
        assertNull(CallRules.blockReason("+44 20 7946 0958"))
    }

    @Test fun emergencyNumbersAreRefused() {
        for (n in listOf("911", "112", "999", "000", "988", "110", " 9-1-1 ", "+911")) {
            assertEquals(n, "Argus never calls emergency numbers.", CallRules.blockReason(n))
        }
    }

    @Test fun codesPausesAndShortNumbersAreRefused() {
        assertNotNull(CallRules.blockReason("*67 312 555 2368"))
        assertNotNull(CallRules.blockReason("#31#3125552368"))
        assertNotNull(CallRules.blockReason("3125552368,123"))
        assertNotNull(CallRules.blockReason("3125552368;4"))
        assertNotNull(CallRules.blockReason("3125552368 x12"))
        assertNotNull(CallRules.blockReason("611"))
        assertNotNull(CallRules.blockReason("12345"))
        assertNotNull(CallRules.blockReason(""))
        assertNotNull(CallRules.blockReason("call mom"))
    }
}
