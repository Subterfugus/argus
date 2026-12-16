# Keep source lines so crash reports stay readable.
-keepattributes SourceFile,LineNumberTable,*Annotation*,InnerClasses,Signature,EnclosingMethod
-renamesourcefileattribute SourceFile

# ── kotlinx.serialization ───────────────────────────────────────────────
# The runtime ships consumer rules; these additionally pin our own protocol
# models, whose generated serializers are resolved through companions.
-keepclassmembers @kotlinx.serialization.Serializable class dev.jarvis.app.** {
    *** Companion;
    *** INSTANCE;
    kotlinx.serialization.KSerializer serializer(...);
}
-keepclasseswithmembers class dev.jarvis.app.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class dev.jarvis.app.**$$serializer { *; }
-if @kotlinx.serialization.Serializable class dev.jarvis.app.**
-keepclassmembers class <1> {
    static <1>$Companion Companion;
}
# Field names are the wire format.
-keepclassmembers @kotlinx.serialization.Serializable class dev.jarvis.app.net.** {
    <fields>;
}

# ── OkHttp / Okio ───────────────────────────────────────────────────────
# OkHttp 5 ships its own R8 rules; silence optional TLS provider probes.
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# ── ML Kit (bundled barcode model, no Play Services) ────────────────────
# Consumer rules ship in the AARs; keep the registrars/native bridges that are
# discovered by name so the bundled detector initialises in release builds.
-keep class com.google.mlkit.vision.barcode.bundled.internal.** { *; }
-keep class com.google.mlkit.vision.barcode.internal.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode_bundled.** { *; }
-keep class com.google.mlkit.common.internal.** { *; }
-keep class com.google.mlkit.vision.common.internal.** { *; }
-dontwarn com.google.android.gms.**
-dontwarn com.google.mlkit.**
