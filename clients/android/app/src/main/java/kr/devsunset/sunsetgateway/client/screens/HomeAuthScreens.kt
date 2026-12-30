package kr.devsunset.sunsetgateway.client.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Circle
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Login
import androidx.compose.material.icons.filled.Logout
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.RocketLaunch
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kr.devsunset.sunsetgateway.client.CaptureInterceptor
import kr.devsunset.sunsetgateway.client.StepState
import kr.devsunset.sunsetgateway.client.TesterViewModel
import kr.devsunset.sunsetgateway.client.ui.KeyValueRow
import kr.devsunset.sunsetgateway.client.ui.LabeledField
import kr.devsunset.sunsetgateway.client.ui.PrimaryActionButton
import kr.devsunset.sunsetgateway.client.ui.SecondaryActionButton
import kr.devsunset.sunsetgateway.client.ui.SectionCard
import kr.devsunset.sunsetgateway.client.ui.StatusBadge
import kr.devsunset.sunsetgateway.client.ui.SunsetColors

private fun screenPadding() = Modifier.padding(horizontal = 16.dp, vertical = 14.dp)

@Composable
fun HomeScreen(vm: TesterViewModel, onOpenSettings: () -> Unit) {
    LazyColumn(
        modifier = screenPadding(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = Icons.Filled.Favorite,
                title = "연결 상태",
                description = "게이트웨이를 거쳐 샘플 서비스까지 닿는지 확인합니다.",
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    StatusBadge(
                        text = when (vm.connectionOk) {
                            true -> "연결됨"
                            false -> "연결 실패"
                            null -> "미확인"
                        },
                        ok = vm.connectionOk,
                    )
                    Spacer(Modifier.width(10.dp))
                    Text(
                        vm.connectionDetail,
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                        modifier = Modifier.weight(1f),
                    )
                }
                Spacer(Modifier.height(12.dp))
                KeyValueRow("게이트웨이", vm.settings.gatewayUrl)
                KeyValueRow("라우트", "/gw/${vm.settings.routeSlug}/*")
                KeyValueRow("클라이언트 앱", vm.settings.appId)
                KeyValueRow(
                    "세션",
                    vm.sessionToken?.let { "발급됨 · 만료 ${vm.sessionExpiresAt ?: "-"}" } ?: "없음",
                )
                KeyValueRow("로그인", vm.authUserLabel ?: "로그아웃 상태")
                Spacer(Modifier.height(12.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = "연결 확인",
                        icon = Icons.Filled.Refresh,
                        busy = vm.busyLabel == "연결 확인",
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { vm.checkConnection() }
                    SecondaryActionButton(
                        text = "접속 설정",
                        icon = Icons.Filled.Key,
                        modifier = Modifier.weight(1f),
                    ) { onOpenSettings() }
                }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.RocketLaunch,
                title = "전체 시나리오",
                description = "연결부터 로그아웃까지 15단계를 실제 호출로 한 번에 시험합니다.",
            ) {
                PrimaryActionButton(
                    text = if (vm.scenarioRunning) "실행 중…" else "원클릭 전체 실행",
                    icon = Icons.Filled.PlayArrow,
                    busy = vm.scenarioRunning,
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.runAllScenario() }
                if (vm.steps.isNotEmpty()) {
                    Spacer(Modifier.height(14.dp))
                    val passed = vm.steps.count { it.state == StepState.PASS }
                    val finished = vm.steps.count { it.state == StepState.PASS || it.state == StepState.FAIL }
                    Text(
                        "진행 $finished/${vm.steps.size} · 성공 $passed",
                        style = MaterialTheme.typography.labelMedium,
                        color = SunsetColors.TextMuted,
                    )
                }
            }
        }
        itemsIndexed(vm.steps) { index, step ->
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(vertical = 7.dp),
                ) {
                    when (step.state) {
                        StepState.PASS -> Icon(
                            Icons.Filled.CheckCircle, contentDescription = "성공",
                            tint = SunsetColors.Green, modifier = Modifier.size(20.dp),
                        )
                        StepState.FAIL -> Icon(
                            Icons.Filled.Error, contentDescription = "실패",
                            tint = SunsetColors.Red, modifier = Modifier.size(20.dp),
                        )
                        StepState.RUNNING -> CircularProgressIndicator(
                            modifier = Modifier.size(18.dp), strokeWidth = 2.dp,
                            color = SunsetColors.Amber,
                        )
                        StepState.IDLE -> Icon(
                            Icons.Filled.Circle, contentDescription = "대기",
                            tint = SunsetColors.Outline, modifier = Modifier.size(20.dp),
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            "${index + 1}. ${step.name}",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (step.detail.isNotEmpty()) {
                            Text(
                                step.detail,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (step.state == StepState.FAIL) {
                                    SunsetColors.Red
                                } else {
                                    SunsetColors.TextMuted
                                },
                            )
                        }
                    }
                    if (step.status != null || step.durationMs != null) {
                        Text(
                            listOfNotNull(
                                step.status?.let { "HTTP $it" },
                                step.durationMs?.let { "${it}ms" },
                            ).joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = SunsetColors.TextMuted,
                        )
                    }
                }
                if (index < vm.steps.lastIndex) {
                    HorizontalDivider(color = SunsetColors.Outline)
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

@Composable
fun AuthScreen(vm: TesterViewModel) {
    LazyColumn(
        modifier = screenPadding(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = Icons.Filled.VerifiedUser,
                title = "게이트웨이 세션",
                description = "POST /gw/_session 으로 발급받아 x-session-token 헤더로 보냅니다.",
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    StatusBadge(
                        text = if (vm.sessionToken != null) "세션 보유" else "세션 없음",
                        ok = if (vm.sessionToken != null) true else null,
                    )
                    Spacer(Modifier.width(10.dp))
                    Text(
                        vm.sessionToken?.let {
                            "${CaptureInterceptor.maskSecret(it)} · 만료 ${vm.sessionExpiresAt ?: "-"}"
                        } ?: "SDK가 만료 시 한 번 자동 재발급합니다.",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                    )
                }
                Spacer(Modifier.height(14.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = "세션 발급",
                        icon = Icons.Filled.Key,
                        busy = vm.busyLabel == "세션 발급",
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { vm.createSession() }
                    SecondaryActionButton(
                        text = "세션 체크",
                        icon = Icons.Filled.Schedule,
                        enabled = vm.busyLabel == null && vm.sessionToken != null,
                        modifier = Modifier.weight(1f),
                    ) { vm.checkSession() }
                }
                Spacer(Modifier.height(10.dp))
                SecondaryActionButton(
                    text = "보관 토큰 지우기 (자동 재발급 시험)",
                    icon = Icons.Filled.Refresh,
                    enabled = vm.sessionToken != null,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.clearSession() }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.Person,
                title = "샘플 서비스 로그인",
                description = "라우트를 거쳐 /auth/login · /auth/me · /auth/logout 을 호출합니다.",
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    StatusBadge(
                        text = vm.authUserLabel ?: "로그아웃 상태",
                        ok = if (vm.authToken != null) true else null,
                    )
                }
                Spacer(Modifier.height(14.dp))
                LabeledField(
                    label = "사용자 이름",
                    value = vm.username,
                    onValueChange = { vm.username = it },
                    hint = "demo",
                )
                Spacer(Modifier.height(12.dp))
                LabeledField(
                    label = "비밀번호",
                    value = vm.password,
                    onValueChange = { vm.password = it },
                    secret = true,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "기본 계정 demo는 로컬 데모 전용입니다. 운영에서는 데모 클라이언트와 함께 삭제하십시오.",
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.Yellow,
                )
                Spacer(Modifier.height(14.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = "로그인",
                        icon = Icons.Filled.Login,
                        busy = vm.busyLabel == "로그인",
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { vm.login() }
                    SecondaryActionButton(
                        text = "내 정보",
                        icon = Icons.Filled.Person,
                        enabled = vm.busyLabel == null && vm.authToken != null,
                        modifier = Modifier.weight(1f),
                    ) { vm.fetchMe() }
                    SecondaryActionButton(
                        text = "로그아웃",
                        icon = Icons.Filled.Logout,
                        enabled = vm.busyLabel == null && vm.authToken != null,
                        modifier = Modifier.weight(1f),
                    ) { vm.logout() }
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}
