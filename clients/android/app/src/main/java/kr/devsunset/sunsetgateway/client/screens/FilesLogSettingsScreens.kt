package kr.devsunset.sunsetgateway.client.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Article
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.RestartAlt
import androidx.compose.material.icons.filled.Save
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kr.devsunset.sunsetgateway.client.DemoDefaults
import kr.devsunset.sunsetgateway.client.Exchange
import kr.devsunset.sunsetgateway.client.GatewaySettings
import kr.devsunset.sunsetgateway.client.SampleFile
import kr.devsunset.sunsetgateway.client.TesterViewModel
import kr.devsunset.sunsetgateway.client.ui.CodeBlock
import kr.devsunset.sunsetgateway.client.ui.KeyValueRow
import kr.devsunset.sunsetgateway.client.ui.LabeledField
import kr.devsunset.sunsetgateway.client.ui.PrimaryActionButton
import kr.devsunset.sunsetgateway.client.ui.SecondaryActionButton
import kr.devsunset.sunsetgateway.client.ui.SectionCard
import kr.devsunset.sunsetgateway.client.ui.StatusBadge
import kr.devsunset.sunsetgateway.client.ui.SunsetColors

@Composable
fun FilesScreen(vm: TesterViewModel) {
    var deleteTarget by remember { mutableStateOf<SampleFile?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) vm.uploadPickedFile(uri)
    }

    LaunchedEffect(Unit) {
        if (vm.files.isEmpty() && vm.busyLabel == null) vm.refreshFiles()
    }

    LazyColumn(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = Icons.Filled.UploadFile,
                title = "파일 업로드",
                description = "시스템 파일 선택으로 고른 파일을 multipart로 POST /files 에 올립니다.",
            ) {
                PrimaryActionButton(
                    text = "파일 선택해 업로드",
                    icon = Icons.Filled.FolderOpen,
                    busy = vm.busyLabel == "파일 업로드",
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) { picker.launch(arrayOf("*/*")) }
                vm.uploadProgress?.let { progress ->
                    Spacer(Modifier.height(14.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            vm.uploadLabel.ifEmpty { "업로드 중" },
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            "${(progress * 100).toInt()}%",
                            style = MaterialTheme.typography.labelMedium,
                            color = SunsetColors.Amber,
                        )
                    }
                    Spacer(Modifier.height(6.dp))
                    LinearProgressIndicator(
                        progress = { progress },
                        modifier = Modifier.fillMaxWidth().height(8.dp),
                        color = SunsetColors.Amber,
                        trackColor = SunsetColors.SurfaceVariant,
                    )
                }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.Article,
                title = "업로드된 파일",
                description = "GET /files · ${vm.files.size}건. 다운로드는 기기 다운로드 폴더에 저장됩니다.",
            ) {
                SecondaryActionButton(
                    text = "목록 새로고침",
                    icon = Icons.Filled.Refresh,
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.refreshFiles() }
            }
        }
        if (vm.files.isEmpty()) {
            item {
                Text(
                    "업로드된 파일이 없습니다.",
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.TextMuted,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
        }
        items(vm.files, key = { it.id }) { file ->
            SectionCard(icon = Icons.Filled.Article, title = file.originalName, description = file.mimeType) {
                KeyValueRow("크기", TesterViewModel.formatBytes(file.size))
                KeyValueRow("업로드", file.uploadedAt)
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = "다운로드 저장",
                        icon = Icons.Filled.Download,
                        busy = vm.busyLabel == "파일 다운로드",
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { vm.downloadAndSave(file) }
                    SecondaryActionButton(
                        text = "삭제",
                        icon = Icons.Filled.Delete,
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { deleteTarget = file }
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("파일 삭제") },
            text = { Text("'${target.originalName}'을(를) 삭제하시겠습니까? DELETE /files/{id} 를 호출합니다.") },
            confirmButton = {
                TextButton(onClick = {
                    vm.deleteFile(target)
                    deleteTarget = null
                }) { Text("삭제", color = SunsetColors.Red, fontWeight = FontWeight.Bold) }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) { Text("취소") }
            },
            containerColor = SunsetColors.Surface,
        )
    }
}

@Composable
fun LogScreen(vm: TesterViewModel) {
    var selected by remember { mutableStateOf<Exchange?>(null) }
    LazyColumn(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("요청 로그", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "최근 ${vm.exchanges.size}건 · 누르면 헤더와 본문을 봅니다.",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                    )
                }
                SecondaryActionButton(
                    text = "비우기",
                    icon = Icons.Filled.Delete,
                    enabled = vm.exchanges.isNotEmpty(),
                ) { vm.clearLog() }
            }
        }
        if (vm.exchanges.isEmpty()) {
            item {
                Text(
                    "아직 호출 기록이 없습니다. 홈에서 연결 확인이나 전체 시나리오를 실행하십시오.",
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.TextMuted,
                )
            }
        }
        items(vm.exchanges, key = { it.id }) { exchange ->
            SectionCard(
                icon = Icons.Filled.Article,
                title = exchange.label,
                description = "${exchange.method} ${exchange.url}",
                modifier = Modifier.clickable { selected = exchange },
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    StatusBadge(
                        text = exchange.status?.let { "HTTP $it" } ?: "실패",
                        ok = exchange.ok,
                    )
                    Spacer(Modifier.width(10.dp))
                    Text(
                        "${exchange.durationMs}ms · 요청 ${TesterViewModel.formatBytes(exchange.requestBytes)}" +
                            " · 응답 ${TesterViewModel.formatBytes(exchange.responseBytes)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                    )
                }
                exchange.traceId?.let {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "추적 ID $it",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                    )
                }
                exchange.error?.let {
                    Spacer(Modifier.height(6.dp))
                    Text(it, style = MaterialTheme.typography.bodySmall, color = SunsetColors.Red)
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }

    selected?.let { exchange ->
        AlertDialog(
            onDismissRequest = { selected = null },
            title = { Text(exchange.label) },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    KeyValueRow("요청", "${exchange.method} ${exchange.url}")
                    KeyValueRow("상태", exchange.status?.let { "HTTP $it" } ?: "실패")
                    KeyValueRow("소요 시간", "${exchange.durationMs}ms")
                    KeyValueRow("추적 ID", exchange.traceId ?: "-")
                    KeyValueRow(
                        "전송 크기",
                        "요청 ${TesterViewModel.formatBytes(exchange.requestBytes)} · " +
                            "응답 ${TesterViewModel.formatBytes(exchange.responseBytes)}",
                    )
                    Spacer(Modifier.height(12.dp))
                    Text("요청 헤더", style = MaterialTheme.typography.labelMedium, color = SunsetColors.TextMuted)
                    Spacer(Modifier.height(5.dp))
                    CodeBlock(exchange.requestHeaders)
                    Spacer(Modifier.height(12.dp))
                    Text("요청 본문", style = MaterialTheme.typography.labelMedium, color = SunsetColors.TextMuted)
                    Spacer(Modifier.height(5.dp))
                    CodeBlock(exchange.requestBodyPreview)
                    Spacer(Modifier.height(12.dp))
                    Text("응답 헤더", style = MaterialTheme.typography.labelMedium, color = SunsetColors.TextMuted)
                    Spacer(Modifier.height(5.dp))
                    CodeBlock(exchange.responseHeaders)
                    Spacer(Modifier.height(12.dp))
                    Text("응답 본문 (전송 형태)", style = MaterialTheme.typography.labelMedium, color = SunsetColors.TextMuted)
                    Spacer(Modifier.height(5.dp))
                    CodeBlock(exchange.responseBodyPreview)
                    exchange.decodedPreview?.let { decoded ->
                        Spacer(Modifier.height(12.dp))
                        Text(
                            "응답 본문 (SDK 복호화 후)",
                            style = MaterialTheme.typography.labelMedium,
                            color = SunsetColors.Amber,
                        )
                        Spacer(Modifier.height(5.dp))
                        CodeBlock(TesterViewModel.prettyJson(decoded))
                    }
                    exchange.error?.let {
                        Spacer(Modifier.height(12.dp))
                        Text(it, color = SunsetColors.Red, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { selected = null }) { Text("닫기", fontWeight = FontWeight.Bold) }
            },
            containerColor = SunsetColors.Surface,
        )
    }
}

@Composable
fun SettingsScreen(vm: TesterViewModel) {
    var gatewayUrl by remember(vm.settings) { mutableStateOf(vm.settings.gatewayUrl) }
    var routeSlug by remember(vm.settings) { mutableStateOf(vm.settings.routeSlug) }
    var appId by remember(vm.settings) { mutableStateOf(vm.settings.appId) }
    var apiKey by remember(vm.settings) { mutableStateOf(vm.settings.apiKey) }
    var encryptionKey by remember(vm.settings) { mutableStateOf(vm.settings.encryptionKey) }

    LazyColumn(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = Icons.Filled.Settings,
                title = "게이트웨이 접속 설정",
                description = "저장하면 즉시 새 주소·키로 클라이언트를 다시 만듭니다.",
            ) {
                LabeledField(
                    label = "게이트웨이 주소",
                    value = gatewayUrl,
                    onValueChange = { gatewayUrl = it },
                    hint = DemoDefaults.GATEWAY_URL,
                    keyboardType = KeyboardType.Uri,
                    mono = true,
                )
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.Top) {
                    Icon(
                        Icons.Filled.Info, contentDescription = null,
                        tint = SunsetColors.Blue, modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        "에뮬레이터는 http://10.0.2.2:8280 (호스트 PC의 localhost), " +
                            "실기기는 같은 Wi-Fi에서 PC의 LAN 주소(예: http://192.168.0.10:8280)를 쓰십시오. " +
                            "실기기에서는 PC 방화벽에서 8280 포트를 열어야 합니다.",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.TextMuted,
                    )
                }
                Spacer(Modifier.height(14.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    LabeledField(
                        label = "라우트 slug",
                        value = routeSlug,
                        onValueChange = { routeSlug = it },
                        hint = "sample",
                        modifier = Modifier.weight(1f),
                        mono = true,
                    )
                    LabeledField(
                        label = "클라이언트 앱 ID",
                        value = appId,
                        onValueChange = { appId = it },
                        hint = "demo-web",
                        modifier = Modifier.weight(1f),
                        mono = true,
                    )
                }
                Spacer(Modifier.height(12.dp))
                LabeledField(
                    label = "API 키 (x-api-key)",
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    secret = true,
                    mono = true,
                )
                Spacer(Modifier.height(12.dp))
                LabeledField(
                    label = "암호화 키 (base64 32바이트)",
                    value = encryptionKey,
                    onValueChange = { encryptionKey = it },
                    secret = true,
                    mono = true,
                )
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.Top) {
                    Icon(
                        Icons.Filled.Warning, contentDescription = null,
                        tint = SunsetColors.Yellow, modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        "기본 API 키·암호화 키·앱 ID(demo-web)는 로컬 데모 전용입니다. " +
                            "운영에서는 콘솔에서 발급한 값으로 교체하고 데모 클라이언트를 삭제하십시오.",
                        style = MaterialTheme.typography.bodySmall,
                        color = SunsetColors.Yellow,
                    )
                }
                Spacer(Modifier.height(16.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = "저장",
                        icon = Icons.Filled.Save,
                        modifier = Modifier.weight(1f),
                    ) {
                        vm.saveSettings(
                            GatewaySettings(
                                gatewayUrl = gatewayUrl.trim(),
                                routeSlug = routeSlug.trim(),
                                appId = appId.trim(),
                                apiKey = apiKey.trim(),
                                encryptionKey = encryptionKey.trim(),
                            ),
                        )
                    }
                    SecondaryActionButton(
                        text = "데모 기본값 복원",
                        icon = Icons.Filled.RestartAlt,
                        modifier = Modifier.weight(1f),
                    ) { vm.resetSettings() }
                }
                Spacer(Modifier.height(10.dp))
                SecondaryActionButton(
                    text = "저장 후 연결 확인",
                    icon = Icons.Filled.Key,
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    vm.saveSettings(
                        GatewaySettings(
                            gatewayUrl = gatewayUrl.trim(),
                            routeSlug = routeSlug.trim(),
                            appId = appId.trim(),
                            apiKey = apiKey.trim(),
                            encryptionKey = encryptionKey.trim(),
                        ),
                    )
                    vm.checkConnection()
                }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.Info,
                title = "이 앱에 대해",
                description = "SUNSET GATEWAY 미들웨어를 단말에서 직접 눌러 시험하는 테스트 앱입니다.",
            ) {
                KeyValueRow("패키지", "kr.devsunset.sunsetgateway.client")
                KeyValueRow("버전", "1.0.0")
                KeyValueRow("SDK", "sdk/kotlin SunsetGatewayClient 재사용")
                KeyValueRow("암호화", "v2 바이너리 프레임 · 필드 암호화")
                HorizontalDivider(
                    color = SunsetColors.Outline,
                    modifier = Modifier.padding(vertical = 10.dp),
                )
                Text(
                    "모든 호출은 /gw/{slug}/* 로 나가며 x-api-key, x-session-token, " +
                        "x-client-app/os/device 헤더가 붙습니다. 결과는 로그 탭에서 상태 코드·" +
                        "소요 시간·추적 ID·본문까지 확인할 수 있습니다.",
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.TextMuted,
                )
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}
