package dev.jarvis.app.tools

import dev.jarvis.app.net.NoticeSettings

/**
 * Which notifications this phone hands to the PC's notice engine. Decided here, so anything else never
 * leaves the phone: only apps the user picked (plus known delivery apps for "delivered" notices when
 * deliveries are on), only messages, missed calls and deliveries, and never codes, sign-in, banking or
 * anything else that looks sensitive. The PC checks again (core/src/notices/phone.ts).
 */
object NoticeFilter {
    private val SENSITIVE_TEXT = Regex(
        "\\b(otp|one[- ]?time|pass ?code|passcode|verification|verify|security code|auth(entication|orization)? code|log[- ]?in code|" +
            "sign[- ]?in|2fa|two[- ]factor|mfa|pin\\b|password|reset your|confirm(ation)? code|access code|code is|your code|bank|banking|" +
            "balance|transaction|debit(ed)?|credit(ed)? (card|to)|card ending|payment (of|received|sent|due)|transfer(red)? (of|to|from)|" +
            "withdrawal|deposit(ed)?|wire|routing|account (number|ending|alert)|ssn|social security|tax id)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val CODE_SHAPE = Regex(
        "\\b(code|pin|otp)\\b[^\\n]{0,40}\\b\\d{4,8}\\b|\\b\\d{4,8}\\b[^\\n]{0,40}\\b(code|pin|otp)\\b|\\b[A-Z]-\\d{4,8}\\b",
        RegexOption.IGNORE_CASE,
    )
    private val SENSITIVE_PKG = Regex(
        "(authenticator|\\bauth\\b|\\.otp|bank|banking|wallet|paypal|venmo|cashapp|squareup\\.cash|zelle|chase|wellsfargo|citi|capitalone|" +
            "amex|americanexpress|discover|schwab|fidelity|vanguard|robinhood|coinbase|binance|crypto|1password|bitwarden|lastpass|dashlane|" +
            "keepass|okta|duosecurity|\\.duo\\.|yubico|authy|microsoft\\.msa|google\\.android\\.gms)",
        RegexOption.IGNORE_CASE,
    )
    private val DELIVERY_APPS = Regex(
        "^(com\\.amazon\\.mShop\\.android\\.shopping|com\\.amazon\\.(windowshop|avod)|com\\.ups\\.mobile\\.android|com\\.fedex\\.ida\\.android|" +
            "com\\.usps\\.|gov\\.usps\\.|com\\.dhl\\.|de\\.dhl\\.|com\\.royalmail\\.|uk\\.co\\.royalmail\\.|ca\\.canadapost\\.|com\\.canadapost\\.|" +
            "com\\.shopify\\.arrive|com\\.aftership\\.|com\\.parcelapp|com\\.ontrac|com\\.lasership|com\\.walmart\\.android|com\\.target\\.ui|" +
            "com\\.ebay\\.mobile|com\\.alibaba\\.aliexpresshd|com\\.einnovation\\.temu|com\\.dd\\.doordash|com\\.ubercab\\.eats|" +
            "com\\.grubhub\\.android|com\\.instacart\\.client|com\\.evri\\.|com\\.yodel\\.|com\\.dpd\\.|com\\.purolator\\.|com\\.intelcom\\.|au\\.com\\.auspost\\.)",
    )
    private val DELIVERED = Regex(
        "\\b(has been delivered|have been delivered|was delivered|were delivered|got delivered|is delivered|delivered today|delivered to|" +
            "delivered at|delivered in your|delivered!|delivered\\.|delivered$|left at (your|the)|left in (your|the)|handed (to|directly)|" +
            "your order is here|order has arrived|has arrived|was dropped off|been dropped off)",
        RegexOption.IGNORE_CASE,
    )
    private val NOT_YET = Regex(
        "\\b(will be delivered|to be delivered|should be delivered|expected|estimated|arriving|out for delivery|on (its|the) way|scheduled|" +
            "delivered (by|between|tomorrow)|could not be delivered|couldn'?t be delivered|not delivered|delivery attempt|failed|delayed)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val MESSAGING_APPS = Regex(
        "^(com\\.google\\.android\\.apps\\.messaging|com\\.samsung\\.android\\.messaging|com\\.android\\.mms|com\\.whatsapp|com\\.whatsapp\\.w4b|" +
            "org\\.telegram\\.messenger|org\\.thoughtcrime\\.securesms|com\\.facebook\\.orca|com\\.discord|com\\.Slack|com\\.instagram\\.android|" +
            "com\\.snapchat\\.android|com\\.google\\.android\\.apps\\.dynamite|com\\.microsoft\\.teams|com\\.viber\\.voip|jp\\.naver\\.line\\.android|" +
            "com\\.tencent\\.mm|com\\.kakao\\.talk|com\\.google\\.android\\.apps\\.googlevoice|com\\.textra|xyz\\.klinker\\.messenger|" +
            "com\\.verizon\\.messaging\\.vzmsgs)",
    )
    /** Clock apps: their alarm and timer notifications ring on the phone only, never as an Argus notice. */
    private val CLOCK_APPS = Regex(
        "^(com\\.google\\.android\\.deskclock|com\\.android\\.deskclock|com\\.sec\\.android\\.app\\.clockpackage|" +
            "com\\.oneplus\\.deskclock|com\\.coloros\\.alarmclock|com\\.oplus\\.alarmclock|com\\.android\\.alarmclock|" +
            "com\\.miui\\.clock|com\\.huawei\\.deskclock|com\\.hihonor\\.deskclock|" +
            "com\\.lge\\.clock|com\\.asus\\.deskclock|com\\.zte\\.deskclock|" +
            "com\\.vivo\\.alarmclock|com\\.bbk\\.alarmclock|com\\.nothing\\.deskclock)(\\.|$)",
    )
    private val MISSED = Regex("\\bmissed( video| voice)? call", RegexOption.IGNORE_CASE)

    /** An alarm or timer ringing (category "alarm") or anything from a clock app. */
    fun isClock(pkg: String, category: String?): Boolean = category == "alarm" || CLOCK_APPS.containsMatchIn(pkg)

    fun isSensitive(pkg: String, app: String, title: String, text: String): Boolean {
        if (SENSITIVE_PKG.containsMatchIn(pkg) || SENSITIVE_PKG.containsMatchIn(app.replace(Regex("\\s+"), ""))) return true
        val all = "$title\n$text"
        return SENSITIVE_TEXT.containsMatchIn(all) || CODE_SHAPE.containsMatchIn(all)
    }

    fun looksDelivered(title: String, text: String): Boolean {
        val all = "$title $text"
        return DELIVERED.containsMatchIn(all) && !NOT_YET.containsMatchIn(all)
    }

    /** True when this notification may go to the PC. [settings] null = an older PC: nothing goes. */
    fun shouldForward(settings: NoticeSettings?, pkg: String, app: String, category: String?, title: String, text: String): Boolean {
        val s = settings ?: return false
        // The phone's own alarms ring there only; a copy from Argus would ring twice.
        if (isClock(pkg, category)) return false
        if (isSensitive(pkg, app, title, text)) return false
        val allowed = s.apps.any { it.pkg == pkg }
        if (s.deliveries && (allowed || DELIVERY_APPS.containsMatchIn(pkg)) && looksDelivered(title, text)) return true
        if (!s.digest || !allowed) return false
        if (category == "missed_call" || MISSED.containsMatchIn("$title $text")) return true
        if (category == "call") return false
        return category == "msg" || MESSAGING_APPS.containsMatchIn(pkg)
    }

    /** Anything forwarding could ever need (decides whether to keep the listener's forwarder busy at all). */
    fun anyEnabled(settings: NoticeSettings?): Boolean = settings != null && (settings.deliveries || (settings.digest && settings.apps.isNotEmpty()))
}
