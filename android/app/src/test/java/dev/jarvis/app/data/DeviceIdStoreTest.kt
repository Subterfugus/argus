package dev.jarvis.app.data

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class DeviceIdStoreTest {
    @Test
    fun movesTheOldIdOutOfTheBackedUpPrefs() {
        val legacy = FakePrefs(mutableMapOf("deviceId" to "old-id", "scene" to "void"))
        val current = FakePrefs()
        assertEquals("old-id", DeviceIdStore.resolve(current, legacy) { "new" })
        assertEquals("old-id", current.getString("deviceId", null))
        assertFalse(legacy.contains("deviceId"))
        assertEquals("void", legacy.getString("scene", null))
    }

    @Test
    fun keepsTheStoredIdAndDropsALeftoverCopy() {
        val legacy = FakePrefs(mutableMapOf("deviceId" to "restored-from-backup"))
        val current = FakePrefs(mutableMapOf("deviceId" to "mine"))
        assertEquals("mine", DeviceIdStore.resolve(current, legacy) { "new" })
        assertFalse(legacy.contains("deviceId"))
    }

    @Test
    fun makesANewIdOnAFreshInstall() {
        val current = FakePrefs()
        assertEquals("new", DeviceIdStore.resolve(current, FakePrefs()) { "new" })
        assertEquals("new", DeviceIdStore.resolve(current, FakePrefs()) { "other" })
    }
}

/** Just enough SharedPreferences for these tests. */
internal class FakePrefs(private val map: MutableMap<String, Any?> = mutableMapOf()) : SharedPreferences {
    override fun getAll(): MutableMap<String, *> = map
    override fun getString(key: String, defValue: String?): String? = map[key] as? String ?: defValue
    override fun getStringSet(key: String, defValues: MutableSet<String>?): MutableSet<String>? = defValues
    override fun getInt(key: String, defValue: Int): Int = map[key] as? Int ?: defValue
    override fun getLong(key: String, defValue: Long): Long = map[key] as? Long ?: defValue
    override fun getFloat(key: String, defValue: Float): Float = map[key] as? Float ?: defValue
    override fun getBoolean(key: String, defValue: Boolean): Boolean = map[key] as? Boolean ?: defValue
    override fun contains(key: String): Boolean = map.containsKey(key)
    override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val puts = mutableMapOf<String, Any?>()
        private val removes = mutableSetOf<String>()
        override fun putString(key: String, value: String?) = apply { puts[key] = value }
        override fun putStringSet(key: String, values: MutableSet<String>?) = apply { puts[key] = values }
        override fun putInt(key: String, value: Int) = apply { puts[key] = value }
        override fun putLong(key: String, value: Long) = apply { puts[key] = value }
        override fun putFloat(key: String, value: Float) = apply { puts[key] = value }
        override fun putBoolean(key: String, value: Boolean) = apply { puts[key] = value }
        override fun remove(key: String) = apply { removes += key }
        override fun clear() = apply { map.clear() }
        override fun commit(): Boolean { apply(); return true }
        override fun apply() {
            removes.forEach { map.remove(it) }
            map.putAll(puts)
        }
    }
}
