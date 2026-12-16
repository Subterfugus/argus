package dev.jarvis.app.tools

import dev.jarvis.app.net.NoticeApp
import dev.jarvis.app.net.NoticeSettings
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NoticeFilterTest {
    private val sms = "com.google.android.apps.messaging"
    private val picked = NoticeSettings(digest = true, apps = listOf(NoticeApp(sms, "Messages"), NoticeApp("com.google.android.dialer", "Phone")))

    @Test fun codesSignInAndBankingNeverLeaveThePhone() {
        for (text in listOf(
            "Your verification code is 482913",
            "G-482913 is your Google verification code.",
            "482913 is your one-time passcode",
            "Use code 7731 to sign in",
            "Your card ending 1234 was charged \$52.10",
            "Transaction alert: \$200 debited",
            "Reset your password here",
        )) {
            assertFalse(text, NoticeFilter.shouldForward(picked, sms, "Messages", "msg", "12345", text))
        }
        val bank = picked.copy(apps = picked.apps + NoticeApp("com.chase.sig.android", "Chase"))
        assertFalse(NoticeFilter.shouldForward(bank, "com.chase.sig.android", "Chase", "msg", "Chase", "Hello"))
        val auth = picked.copy(apps = picked.apps + NoticeApp("com.google.android.apps.authenticator2", "Authenticator"))
        assertFalse(NoticeFilter.shouldForward(auth, "com.google.android.apps.authenticator2", "Authenticator", null, "Authenticator", "New account"))
    }

    @Test fun onlyPickedAppsAndOnlyMessagesAndMissedCalls() {
        assertTrue(NoticeFilter.shouldForward(picked, sms, "Messages", "msg", "Mom", "Call me when you can"))
        assertFalse(NoticeFilter.shouldForward(picked, "com.reddit.frontpage", "Reddit", "social", "r/news", "Trending"))
        assertFalse(NoticeFilter.shouldForward(picked.copy(digest = false), sms, "Messages", "msg", "Mom", "Call me"))
        assertTrue(NoticeFilter.shouldForward(picked, "com.google.android.dialer", "Phone", "missed_call", "Missed call", "Dad"))
        assertFalse(NoticeFilter.shouldForward(picked, "com.google.android.dialer", "Phone", "call", "Incoming call", "Dad"))
        assertFalse("an older PC sends no settings: nothing goes", NoticeFilter.shouldForward(null, sms, "Messages", "msg", "Mom", "Hi"))
    }

    @Test fun theClockAppsAlarmsNeverReachThePc() {
        // Even when the user picked the clock app, its alarm and timer notices ring on the phone only.
        for (pkg in listOf("com.google.android.deskclock", "com.sec.android.app.clockpackage", "com.android.deskclock", "com.oneplus.deskclock")) {
            val s = picked.copy(apps = picked.apps + NoticeApp(pkg, "Clock"), deliveries = true)
            assertFalse(pkg, NoticeFilter.shouldForward(s, pkg, "Clock", "alarm", "Alarm", "07:00 Gym"))
            assertFalse(pkg, NoticeFilter.shouldForward(s, pkg, "Clock", "msg", "Missed alarm", "07:00 Gym"))
            assertTrue(NoticeFilter.isClock(pkg, null))
        }
        assertFalse("category alarm from any app", NoticeFilter.shouldForward(picked, sms, "Messages", "alarm", "Mom", "Wake up"))
        assertTrue(NoticeFilter.isClock("com.example.anything", "alarm"))
        assertFalse(NoticeFilter.isClock("com.google.android.deskclockish", null))
        assertFalse(NoticeFilter.isClock(sms, "msg"))
    }

    @Test fun deliveriesFromDeliveryAppsWithoutPickingThem() {
        val none = NoticeSettings()
        assertTrue(NoticeFilter.shouldForward(none, "com.amazon.mShop.android.shopping", "Amazon", null, "Delivered", "Your package was left at the front door."))
        assertFalse(NoticeFilter.shouldForward(none, "com.amazon.mShop.android.shopping", "Amazon", null, "Out for delivery", "Your package will be delivered today by 8 pm"))
        assertFalse(NoticeFilter.shouldForward(none.copy(deliveries = false), "com.ups.mobile.android", "UPS", null, "Delivered", "Your package has been delivered"))
        assertFalse("not a delivery app, not picked", NoticeFilter.shouldForward(none, "com.example.news", "News", null, "Delivered", "Your package has been delivered"))
        assertTrue(NoticeFilter.looksDelivered("Delivered", "Your package has been delivered"))
        assertFalse(NoticeFilter.looksDelivered("Delivery attempted", "We couldn't deliver your package"))
    }
}
