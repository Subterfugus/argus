package dev.jarvis.app

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import dev.jarvis.app.ui.JarvisChrome
import dev.jarvis.app.ui.PcLine
import dev.jarvis.app.ui.pcLineShown
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.statusBars
import dev.jarvis.app.ui.chat.ConversationsScreen
import dev.jarvis.app.ui.chat.ThreadScreen
import dev.jarvis.app.ui.home.HomeScreen
import dev.jarvis.app.ui.lists.ListsScreen
import dev.jarvis.app.ui.calendar.CalendarScreen
import dev.jarvis.app.ui.pair.OverlayIntroScreen
import dev.jarvis.app.ui.pair.PairScreen
import dev.jarvis.app.ui.pair.needsOverlayPermission
import dev.jarvis.app.ui.settings.SettingsScreen
import dev.jarvis.app.ui.guide.GuideChapterScreen
import dev.jarvis.app.ui.guide.GuideScreen
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JarvisTheme
import dev.jarvis.app.ui.components.OrbPreview
import dev.jarvis.app.ui.components.VisualsPreview

class MainActivity : ComponentActivity() {
    private var autoListen by mutableStateOf(false)
    /** A conversation to open (notification tap, share). Consumed by the nav host. */
    private var openConversation by mutableStateOf<String?>(null)
    /** Open the Lists screen (launcher shortcut). Consumed by the nav host. */
    private var openLists by mutableStateOf(false)
    private var openCalendar by mutableStateOf(false)
    /** Back to Home (the parking sheet opens there). Consumed by the nav host. */
    private var openHome by mutableStateOf(false)
    /** Verify builds only: `--es orbPreview listening --es orbPalette ember` shows the orb in that state. */
    private var orbPreview by mutableStateOf<Pair<String, String?>?>(null)
    /** Verify builds only: `--es visualsB64 <base64 ToolCallView[] JSON>` shows those visuals (VisualsPreview). */
    private var visualsPreview by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.SHOW_WHEN_LOCKED) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        handle(intent)
        graph.assistant.prewarm()
        setContent {
            val prefs by graph.prefs.prefs.collectAsStateWithLifecycle()
            JarvisTheme(scene = prefs.scene, orb = prefs.orb) {
                val nav = rememberNavController()
                val slide = tween<androidx.compose.ui.unit.IntOffset>(300, easing = J.ease)
                LaunchedEffect(openConversation) {
                    val id = openConversation ?: return@LaunchedEffect
                    openConversation = null
                    nav.navigate("thread/$id") {
                        popUpTo("home") { inclusive = false }
                        launchSingleTop = true
                    }
                }
                LaunchedEffect(openHome) {
                    if (!openHome) return@LaunchedEffect
                    openHome = false
                    nav.popBackStack("home", inclusive = false)
                }
                LaunchedEffect(openCalendar) {
                    if (!openCalendar) return@LaunchedEffect
                    openCalendar = false
                    nav.navigate("calendar") {
                        popUpTo("home") { inclusive = false }
                        launchSingleTop = true
                    }
                }
                LaunchedEffect(openLists) {
                    if (!openLists) return@LaunchedEffect
                    openLists = false
                    nav.navigate("lists") {
                        popUpTo("home") { inclusive = false }
                        launchSingleTop = true
                    }
                }
                Box(Modifier.fillMaxSize().background(J.bg)) {
                  // Argus using the PC's screen: a quiet line on top, and the screens below leave it the status bar.
                  val pcLine = pcLineShown()
                  Column(Modifier.fillMaxSize()) {
                    PcLine(onOpenChat = { id -> openConversation = id })
                    NavHost(
                        modifier = Modifier.weight(1f).then(if (pcLine) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier),
                        navController = nav,
                        startDestination = "home",
                        enterTransition = {
                            fadeIn(tween(240, easing = J.ease)) + slideIntoContainer(AnimatedContentTransitionScope.SlideDirection.Start, slide) { it / 10 }
                        },
                        exitTransition = { fadeOut(tween(180, easing = J.ease)) },
                        popEnterTransition = { fadeIn(tween(240, easing = J.ease)) },
                        popExitTransition = {
                            fadeOut(tween(180, easing = J.ease)) + slideOutOfContainer(AnimatedContentTransitionScope.SlideDirection.End, slide) { it / 10 }
                        },
                    ) {
                        composable("home") {
                            HomeScreen(
                                onConversations = { nav.navigate("conversations") { launchSingleTop = true } },
                                onSettings = { nav.navigate("settings") { launchSingleTop = true } },
                                onLists = { nav.navigate("lists") { launchSingleTop = true } },
                                onCalendar = { nav.navigate("calendar") { launchSingleTop = true } },
                                onPair = { manual -> nav.navigate("pair?manual=$manual") { launchSingleTop = true } },
                                onOpenConversation = { id -> nav.navigate("thread/$id") { launchSingleTop = true } },
                                autoListen = autoListen,
                                onAutoListenConsumed = { autoListen = false },
                            )
                        }
                        composable("conversations") { entry ->
                            ConversationsScreen(
                                onBack = { nav.back(entry) },
                                onOpen = { id -> if (nav.isTop(entry)) nav.navigate("thread/$id") },
                                onNew = {
                                    graph.assistant.newConversation()
                                    nav.popBackStack("home", inclusive = false)
                                },
                                onOpenMessage = { id, messageId ->
                                    nav.navigate("thread/$id" + (messageId?.let { "?focus=" + android.net.Uri.encode(it) } ?: ""))
                                },
                            )
                        }
                        composable(
                            "thread/{id}?focus={focus}",
                            arguments = listOf(
                                navArgument("id") { type = NavType.StringType },
                                navArgument("focus") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) { entry ->
                            ThreadScreen(
                                entry.arguments?.getString("id").orEmpty(),
                                onBack = { nav.back(entry) },
                                focusMessageId = entry.arguments?.getString("focus"),
                            )
                        }
                        composable("lists") { entry ->
                            ListsScreen(onBack = { nav.back(entry) })
                        }
                        composable("calendar") { entry ->
                            CalendarScreen(onBack = { nav.back(entry) })
                        }
                        composable("settings") { entry ->
                            SettingsScreen(
                                onBack = { nav.back(entry) },
                                onPair = { nav.navigate("pair?manual=false") },
                                onGuide = { nav.navigate("guide") { launchSingleTop = true } },
                            )
                        }
                        composable("guide") { entry ->
                            GuideScreen(onBack = { nav.back(entry) }, onOpen = { id -> nav.navigate("guide/" + android.net.Uri.encode(id)) })
                        }
                        composable("guide/{id}", arguments = listOf(navArgument("id") { type = NavType.StringType })) { entry ->
                            val here = entry.arguments?.getString("id").orEmpty()
                            GuideChapterScreen(
                                here,
                                onBack = { nav.back(entry) },
                                // A guide: link opens on top (back returns here).
                                onOpen = { id -> nav.navigate("guide/" + android.net.Uri.encode(id)) },
                                // Previous / Next take this one's place (back goes to where this was opened from).
                                onStep = { id ->
                                    nav.navigate("guide/" + android.net.Uri.encode(id)) {
                                        popUpTo(entry.destination.id) { inclusive = true }
                                    }
                                },
                            )
                        }
                        composable(
                            "pair?manual={manual}",
                            arguments = listOf(navArgument("manual") { type = NavType.BoolType; defaultValue = false }),
                        ) { entry ->
                            PairScreen(
                                startManual = entry.arguments?.getBoolean("manual") ?: false,
                                onBack = { nav.back(entry) },
                                onDone = {
                                    if (needsOverlayPermission(this@MainActivity)) {
                                        nav.navigate("overlay") { popUpTo("home") { inclusive = false } }
                                    } else {
                                        nav.popBackStack("home", inclusive = false)
                                    }
                                },
                            )
                        }
                        composable("overlay") {
                            OverlayIntroScreen(onDone = { nav.popBackStack("home", inclusive = false) })
                        }
                    }
                  }
                    JarvisChrome()
                    orbPreview?.let { (state, palette) -> OrbPreview(state, palette, onClose = { orbPreview = null }) }
                    visualsPreview?.let { VisualsPreview(it, onClose = { visualsPreview = null }) }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent?) {
        if (BuildConfig.SHOW_WHEN_LOCKED) intent?.getStringExtra("orbPreview")?.let { orbPreview = it to intent.getStringExtra("orbPalette") }
        if (BuildConfig.SHOW_WHEN_LOCKED) intent?.getStringExtra("visualsB64")?.let { visualsPreview = it }
        // Opened from a reminder that would turn into a call: the PC is told it was seen (once per intent).
        intent?.getStringExtra(EXTRA_ACK_TIMER)?.takeIf { it.isNotBlank() }?.let { id ->
            intent.removeExtra(EXTRA_ACK_TIMER)
            sendBroadcast(
                Intent(this, dev.jarvis.app.service.TimerActionReceiver::class.java)
                    .setAction(dev.jarvis.app.service.TimerActionReceiver.ACTION_DONE)
                    .putExtra(dev.jarvis.app.service.TimerActionReceiver.EXTRA_TIMER_ID, id)
                    .putExtra(dev.jarvis.app.service.TimerActionReceiver.EXTRA_ACK, true),
            )
        }
        when (intent?.action) {
            AssistActivity.ACTION_LISTEN -> autoListen = true
            ACTION_OPEN_LISTS -> openLists = true
            ACTION_OPEN_CALENDAR -> openCalendar = true
            ACTION_SAVE_PARKING, ACTION_OPEN_PARKING -> {
                dev.jarvis.app.places.Parking.request.value = if (intent.action == ACTION_SAVE_PARKING) "save" else "open"
                openHome = true
            }
            ACTION_OPEN_CONVERSATION -> intent.getStringExtra(EXTRA_CONVERSATION_ID)?.takeIf { it.isNotBlank() }?.let { openConversation = it }
        }
    }

    companion object {
        const val ACTION_OPEN_CONVERSATION = "dev.jarvis.app.action.OPEN_CONVERSATION"
        /** Launcher shortcut: straight to the lists (e.g. in a shop). */
        const val ACTION_OPEN_LISTS = "dev.jarvis.app.action.OPEN_LISTS"
        /** The home-screen widget, when it shows an event. */
        const val ACTION_OPEN_CALENDAR = "dev.jarvis.app.action.OPEN_CALENDAR"
        const val EXTRA_CONVERSATION_ID = "conversationId"
        /** A tap on a reminder that has a call waiting on it: just opens the app (see EXTRA_ACK_TIMER). */
        const val ACTION_SEEN_REMINDER = "dev.jarvis.app.action.SEEN_REMINDER"
        /** The reminder (notify.timerId) this tap answers. */
        const val EXTRA_ACK_TIMER = "ackTimer"
        /** Launcher shortcut / Quick Settings tile: save where you parked (and show it). */
        const val ACTION_SAVE_PARKING = "dev.jarvis.app.action.SAVE_PARKING"
        const val ACTION_OPEN_PARKING = "dev.jarvis.app.action.OPEN_PARKING"

        fun openConversationIntent(ctx: android.content.Context, id: String): Intent =
            Intent(ctx, MainActivity::class.java)
                .setAction(ACTION_OPEN_CONVERSATION)
                .putExtra(EXTRA_CONVERSATION_ID, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}

/**
 * A screen's own Back button: pops only while that screen is still on top, and never Home itself. Two quick taps (or
 * Enter twice on a focused Back) used to pop Home too, leaving an empty window that only a back gesture to the launcher
 * got out of.
 */
private fun androidx.navigation.NavHostController.back(from: androidx.navigation.NavBackStackEntry) {
    if (isTop(from) && previousBackStackEntry != null) popBackStack()
}

/** [from] is the screen on top (a second tap during the switch to another screen does nothing). */
private fun androidx.navigation.NavHostController.isTop(from: androidx.navigation.NavBackStackEntry): Boolean =
    currentBackStackEntry?.id == from.id
