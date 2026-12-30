package kr.devsunset.sunsetgateway.client

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Article
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Inventory2
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material.icons.filled.WbSunny
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import kr.devsunset.sunsetgateway.client.screens.AuthScreen
import kr.devsunset.sunsetgateway.client.screens.CallScreen
import kr.devsunset.sunsetgateway.client.screens.CrudScreen
import kr.devsunset.sunsetgateway.client.screens.FilesScreen
import kr.devsunset.sunsetgateway.client.screens.HomeScreen
import kr.devsunset.sunsetgateway.client.screens.LogScreen
import kr.devsunset.sunsetgateway.client.screens.SettingsScreen
import kr.devsunset.sunsetgateway.client.ui.SunsetColors
import kr.devsunset.sunsetgateway.client.ui.SunsetGatewayTheme
import kr.devsunset.sunsetgateway.client.ui.SunsetStripe

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SunsetGatewayTheme {
                SunsetGatewayApp()
            }
        }
    }
}

private enum class Tab(val label: String, val icon: ImageVector) {
    HOME("홈", Icons.Filled.Home),
    AUTH("인증", Icons.Filled.Person),
    CALL("호출", Icons.Filled.SwapHoriz),
    CRUD("CRUD", Icons.Filled.Inventory2),
    FILES("파일", Icons.Filled.FolderOpen),
}

private enum class Overlay { NONE, LOG, SETTINGS }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SunsetGatewayApp(vm: TesterViewModel = viewModel()) {
    var tab by rememberSaveable { mutableStateOf(Tab.HOME) }
    var overlay by rememberSaveable { mutableStateOf(Overlay.NONE) }
    val snackbarHostState = remember { SnackbarHostState() }

    LaunchedEffect(vm.toast) {
        vm.toast?.let { message ->
            snackbarHostState.showSnackbar(message)
            vm.consumeToast()
        }
    }

    Scaffold(
        containerColor = SunsetColors.Background,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            Column {
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = SunsetColors.Background,
                        titleContentColor = SunsetColors.TextPrimary,
                    ),
                    title = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(
                                modifier = Modifier
                                    .size(36.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(
                                        Brush.linearGradient(
                                            listOf(SunsetColors.Amber, SunsetColors.SunsetOrange),
                                        ),
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    Icons.Filled.WbSunny,
                                    contentDescription = null,
                                    tint = SunsetColors.OnAmber,
                                    modifier = Modifier.size(21.dp),
                                )
                            }
                            Spacer(Modifier.width(10.dp))
                            Column {
                                Text(
                                    "SUNSET GATEWAY",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.ExtraBold,
                                )
                                Text(
                                    when (overlay) {
                                        Overlay.LOG -> "요청 로그"
                                        Overlay.SETTINGS -> "접속 설정"
                                        Overlay.NONE -> "Android 클라이언트 테스트 · ${vm.settings.gatewayUrl}"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SunsetColors.TextMuted,
                                    maxLines = 1,
                                )
                            }
                        }
                    },
                    actions = {
                        // 연결 상태 점
                        Box(
                            modifier = Modifier
                                .size(9.dp)
                                .clip(CircleShape)
                                .background(
                                    when (vm.connectionOk) {
                                        true -> SunsetColors.Green
                                        false -> SunsetColors.Red
                                        null -> SunsetColors.TextMuted
                                    },
                                ),
                        )
                        Spacer(Modifier.width(4.dp))
                        IconButton(onClick = {
                            overlay = if (overlay == Overlay.LOG) Overlay.NONE else Overlay.LOG
                        }) {
                            BadgedBox(
                                badge = {
                                    if (vm.exchanges.isNotEmpty()) {
                                        Badge(containerColor = SunsetColors.Amber, contentColor = SunsetColors.OnAmber) {
                                            Text("${vm.exchanges.size}")
                                        }
                                    }
                                },
                            ) {
                                Icon(
                                    Icons.AutoMirrored.Filled.Article,
                                    contentDescription = "요청 로그",
                                    tint = if (overlay == Overlay.LOG) SunsetColors.Amber else SunsetColors.TextMuted,
                                )
                            }
                        }
                        IconButton(onClick = {
                            overlay = if (overlay == Overlay.SETTINGS) Overlay.NONE else Overlay.SETTINGS
                        }) {
                            Icon(
                                Icons.Filled.Settings,
                                contentDescription = "접속 설정",
                                tint = if (overlay == Overlay.SETTINGS) SunsetColors.Amber else SunsetColors.TextMuted,
                            )
                        }
                    },
                )
                SunsetStripe()
            }
        },
        bottomBar = {
            NavigationBar(containerColor = SunsetColors.Surface) {
                Tab.entries.forEach { entry ->
                    NavigationBarItem(
                        selected = overlay == Overlay.NONE && tab == entry,
                        onClick = {
                            tab = entry
                            overlay = Overlay.NONE
                        },
                        icon = { Icon(entry.icon, contentDescription = entry.label) },
                        label = { Text(entry.label, fontWeight = FontWeight.SemiBold) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = SunsetColors.OnAmber,
                            selectedTextColor = SunsetColors.Amber,
                            indicatorColor = SunsetColors.Amber,
                            unselectedIconColor = SunsetColors.TextMuted,
                            unselectedTextColor = SunsetColors.TextMuted,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            when (overlay) {
                Overlay.LOG -> LogScreen(vm)
                Overlay.SETTINGS -> SettingsScreen(vm)
                Overlay.NONE -> when (tab) {
                    Tab.HOME -> HomeScreen(vm, onOpenSettings = { overlay = Overlay.SETTINGS })
                    Tab.AUTH -> AuthScreen(vm)
                    Tab.CALL -> CallScreen(vm)
                    Tab.CRUD -> CrudScreen(vm)
                    Tab.FILES -> FilesScreen(vm)
                }
            }
        }
    }
}
