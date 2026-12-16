package dev.jarvis.app.tools

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MoneyFilterTest {
    @Test fun cardAndBankAlertsAreMoney() {
        assertTrue(MoneyFilter.isMoneyAlert("Example Bank", "A \$42.17 purchase was made at Example Coffee on card ending 4321."))
        assertTrue(MoneyFilter.isMoneyAlert("Refund", "Refund of \$19.99 from Example Shop"))
        assertTrue(MoneyFilter.isMoneyAlert("Card used", "You spent €23.50 at Example Bistro"))
        assertTrue(MoneyFilter.isMoneyAlert("Example Card", "Transaction of USD 64.00 authorized"))
    }

    @Test fun codesAndChatsAreNot() {
        assertFalse(MoneyFilter.isMoneyAlert("Example Bank", "Your verification code is 482913 for your \$0 card"))
        assertFalse(MoneyFilter.isMoneyAlert("Example Bank", "Use one-time passcode 1234 to confirm the \$50 transfer"))
        assertFalse(MoneyFilter.isMoneyAlert("Sam", "lunch at 12?"))
        assertFalse(MoneyFilter.isMoneyAlert("Sam", "it cost \$12, crazy"))
    }
}
