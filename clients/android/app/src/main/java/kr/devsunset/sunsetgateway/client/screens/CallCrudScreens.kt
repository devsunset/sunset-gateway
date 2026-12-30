package kr.devsunset.sunsetgateway.client.screens

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Save
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Send
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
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
import kr.devsunset.sunsetgateway.client.CryptoMode
import kr.devsunset.sunsetgateway.client.SampleItem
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
private fun CryptoModeSelector(vm: TesterViewModel) {
    SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
        CryptoMode.entries.forEachIndexed { index, mode ->
            SegmentedButton(
                selected = vm.cryptoMode == mode,
                onClick = { vm.cryptoMode = mode },
                shape = SegmentedButtonDefaults.itemShape(index = index, count = CryptoMode.entries.size),
                colors = SegmentedButtonDefaults.colors(
                    activeContainerColor = SunsetColors.Amber,
                    activeContentColor = SunsetColors.OnAmber,
                    inactiveContainerColor = SunsetColors.Background,
                    inactiveContentColor = SunsetColors.TextMuted,
                    activeBorderColor = SunsetColors.Amber,
                    inactiveBorderColor = SunsetColors.Outline,
                ),
                modifier = Modifier.weight(1f),
            ) {
                Text(mode.label, fontWeight = FontWeight.Bold)
            }
        }
    }
}

@Composable
fun CallScreen(vm: TesterViewModel) {
    LazyColumn(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = Icons.Filled.SwapHoriz,
                title = "서비스 호출 테스트 (에코)",
                description = "선택한 암호화 모드로 POST /echo 를 보내고 응답을 그대로 봅니다.",
            ) {
                Text(
                    "암호화 모드",
                    style = MaterialTheme.typography.labelMedium,
                    color = SunsetColors.TextMuted,
                )
                Spacer(Modifier.height(6.dp))
                CryptoModeSelector(vm)
                Spacer(Modifier.height(6.dp))
                Text(
                    when (vm.cryptoMode) {
                        CryptoMode.OFF -> "평문 JSON으로 보냅니다. TLS가 전제인 기본 경로입니다."
                        CryptoMode.V2 -> "본문 전체를 v2 바이너리 프레임(고정 29바이트)으로 암호화하고 응답도 암호화받습니다."
                        CryptoMode.FIELD -> "message 필드만 \$enc 로 치환하고 나머지는 평문으로 보냅니다."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.TextMuted,
                )
                Spacer(Modifier.height(14.dp))
                LabeledField(
                    label = "메시지",
                    value = vm.echoMessage,
                    onValueChange = { vm.echoMessage = it },
                )
                Spacer(Modifier.height(14.dp))
                PrimaryActionButton(
                    text = "에코 보내기",
                    icon = Icons.Filled.Send,
                    busy = vm.busyLabel == "에코 호출",
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.sendEcho() }
                if (vm.echoResult.isNotEmpty()) {
                    Spacer(Modifier.height(14.dp))
                    Text(
                        "응답 (SDK 복호화 후)",
                        style = MaterialTheme.typography.labelMedium,
                        color = SunsetColors.TextMuted,
                    )
                    Spacer(Modifier.height(6.dp))
                    CodeBlock(vm.echoResult)
                }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.Lock,
                title = "암호화 방식 비교",
                description = "같은 본문을 세 방식으로 보내 전송 크기와 소요 시간을 비교합니다.",
            ) {
                LabeledField(
                    label = "비교 본문 (JSON)",
                    value = vm.cryptoPayload,
                    onValueChange = { vm.cryptoPayload = it },
                    singleLine = false,
                    minLines = 5,
                    mono = true,
                )
                Spacer(Modifier.height(14.dp))
                PrimaryActionButton(
                    text = "세 방식 비교 실행",
                    icon = Icons.Filled.Lock,
                    busy = vm.busyLabel == "암호화 비교",
                    enabled = vm.busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.compareCrypto() }
                if (vm.cryptoRows.isNotEmpty()) {
                    Spacer(Modifier.height(14.dp))
                    Row(modifier = Modifier.fillMaxWidth()) {
                        Text("방식", Modifier.weight(1.1f), style = MaterialTheme.typography.labelSmall, color = SunsetColors.TextMuted)
                        Text("요청", Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = SunsetColors.TextMuted)
                        Text("응답", Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = SunsetColors.TextMuted)
                        Text("시간", Modifier.weight(0.8f), style = MaterialTheme.typography.labelSmall, color = SunsetColors.TextMuted)
                        Text("결과", Modifier.weight(0.9f), style = MaterialTheme.typography.labelSmall, color = SunsetColors.TextMuted)
                    }
                    Spacer(Modifier.height(6.dp))
                    HorizontalDivider(color = SunsetColors.Outline)
                    vm.cryptoRows.forEach { row ->
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(row.mode.label, Modifier.weight(1.1f), fontWeight = FontWeight.Bold)
                            Text(TesterViewModel.formatBytes(row.requestBytes), Modifier.weight(1f))
                            Text(TesterViewModel.formatBytes(row.responseBytes), Modifier.weight(1f))
                            Text("${row.durationMs}ms", Modifier.weight(0.8f))
                            StatusBadge(
                                text = if (row.ok) "HTTP ${row.status}" else "실패",
                                ok = row.ok,
                            )
                        }
                        Text(
                            row.note,
                            style = MaterialTheme.typography.bodySmall,
                            color = SunsetColors.TextMuted,
                        )
                        HorizontalDivider(color = SunsetColors.Outline)
                    }
                }
                if (vm.cryptoDecoded.isNotEmpty()) {
                    Spacer(Modifier.height(14.dp))
                    Text(
                        "마지막 응답 평문 (복호화 확인)",
                        style = MaterialTheme.typography.labelMedium,
                        color = SunsetColors.TextMuted,
                    )
                    Spacer(Modifier.height(6.dp))
                    CodeBlock(vm.cryptoDecoded)
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

private val CATEGORIES = listOf("문서", "전자기기", "생활용품", "소프트웨어", "기타")

@Composable
fun CrudScreen(vm: TesterViewModel) {
    var editingId by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var category by remember { mutableStateOf(CATEGORIES.first()) }
    var price by remember { mutableStateOf("10000") }
    var stock by remember { mutableStateOf("10") }
    var deleteTarget by remember { mutableStateOf<SampleItem?>(null) }

    LaunchedEffect(Unit) {
        if (vm.items.isEmpty() && vm.busyLabel == null) vm.refreshItems()
    }

    LazyColumn(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            SectionCard(
                icon = if (editingId == null) Icons.Filled.Add else Icons.Filled.Edit,
                title = if (editingId == null) "아이템 등록" else "아이템 수정",
                description = if (editingId == null) {
                    "POST /items 로 샘플 아이템을 만듭니다."
                } else {
                    "PUT /items/{id} 로 선택한 아이템을 바꿉니다."
                },
            ) {
                LabeledField("이름", name, { name = it }, hint = "예: Android 테스트 아이템")
                Spacer(Modifier.height(12.dp))
                LabeledField("설명", description, { description = it }, hint = "설명")
                Spacer(Modifier.height(12.dp))
                Text("카테고리", style = MaterialTheme.typography.labelMedium, color = SunsetColors.TextMuted)
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CATEGORIES.forEach { value ->
                        FilterChip(
                            selected = category == value,
                            onClick = { category = value },
                            label = { Text(value) },
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = SunsetColors.Amber,
                                selectedLabelColor = SunsetColors.OnAmber,
                                containerColor = SunsetColors.Background,
                                labelColor = SunsetColors.TextMuted,
                            ),
                            border = FilterChipDefaults.filterChipBorder(
                                enabled = true,
                                selected = category == value,
                                borderColor = SunsetColors.Outline,
                                selectedBorderColor = SunsetColors.Amber,
                            ),
                        )
                    }
                }
                Spacer(Modifier.height(12.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    LabeledField(
                        "가격(원)", price, { price = it.filter(Char::isDigit) },
                        modifier = Modifier.weight(1f), keyboardType = KeyboardType.Number,
                    )
                    LabeledField(
                        "재고", stock, { stock = it.filter(Char::isDigit) },
                        modifier = Modifier.weight(1f), keyboardType = KeyboardType.Number,
                    )
                }
                Spacer(Modifier.height(14.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryActionButton(
                        text = if (editingId == null) "등록" else "수정 저장",
                        icon = Icons.Filled.Save,
                        busy = vm.busyLabel == "아이템 등록" || vm.busyLabel == "아이템 수정",
                        enabled = vm.busyLabel == null && name.isNotBlank(),
                        modifier = Modifier.weight(1f),
                    ) {
                        vm.saveItem(
                            editingId, name.trim(), description.trim(), category,
                            price.toLongOrNull() ?: 0, stock.toLongOrNull() ?: 0,
                        )
                        editingId = null
                        name = ""
                        description = ""
                    }
                    if (editingId != null) {
                        SecondaryActionButton(
                            text = "취소",
                            icon = Icons.Filled.Refresh,
                            modifier = Modifier.weight(1f),
                        ) {
                            editingId = null
                            name = ""
                            description = ""
                        }
                    }
                }
            }
        }
        item {
            SectionCard(
                icon = Icons.Filled.Search,
                title = "아이템 목록",
                description = "GET /items · 전체 ${vm.itemsTotal}건 중 ${vm.items.size}건 표시",
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.Bottom,
                ) {
                    LabeledField(
                        label = "검색어",
                        value = vm.itemSearch,
                        onValueChange = { vm.itemSearch = it },
                        hint = "이름·설명·카테고리",
                        modifier = Modifier.weight(1f),
                    )
                    PrimaryActionButton(
                        text = "조회",
                        icon = Icons.Filled.Search,
                        busy = vm.busyLabel == "아이템 목록",
                        enabled = vm.busyLabel == null,
                    ) { vm.refreshItems() }
                }
            }
        }
        if (vm.items.isEmpty()) {
            item {
                Text(
                    "표시할 아이템이 없습니다. 조회 버튼을 누르거나 새 아이템을 등록하십시오.",
                    style = MaterialTheme.typography.bodySmall,
                    color = SunsetColors.TextMuted,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
        }
        items(vm.items, key = { it.id }) { item ->
            SectionCard(icon = Icons.Filled.Edit, title = item.name, description = item.description) {
                KeyValueRow("카테고리", item.category)
                KeyValueRow("가격", "%,d원".format(item.price))
                KeyValueRow("재고", "${item.stock}개")
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SecondaryActionButton(
                        text = "수정",
                        icon = Icons.Filled.Edit,
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) {
                        editingId = item.id
                        name = item.name
                        description = item.description
                        category = item.category.ifEmpty { CATEGORIES.first() }
                        price = item.price.toString()
                        stock = item.stock.toString()
                    }
                    SecondaryActionButton(
                        text = "삭제",
                        icon = Icons.Filled.Delete,
                        enabled = vm.busyLabel == null,
                        modifier = Modifier.weight(1f),
                    ) { deleteTarget = item }
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("아이템 삭제") },
            text = { Text("'${target.name}'을(를) 삭제하시겠습니까? DELETE /items/{id} 를 호출합니다.") },
            confirmButton = {
                TextButton(onClick = {
                    vm.deleteItem(target)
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
