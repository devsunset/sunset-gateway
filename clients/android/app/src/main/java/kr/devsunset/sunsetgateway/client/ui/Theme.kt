package kr.devsunset.sunsetgateway.client.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 콘솔과 통일한 다크 테마: GitHub 계열 잉크 배경(#0D1117)에 선셋 앰버 1색 포인트.
 * 웹 콘솔·클라이언트 테스트 앱과 같은 색을 씁니다.
 */
object SunsetColors {
    val Background = Color(0xFF0D1117)
    val Surface = Color(0xFF161B22)
    val SurfaceVariant = Color(0xFF21262D)
    val Outline = Color(0xFF30363D)
    val TextPrimary = Color(0xFFE6EDF3)
    val TextMuted = Color(0xFF8B949E)
    val Amber = Color(0xFFF59E0B)
    val SunsetOrange = Color(0xFFFB923C)
    val OnAmber = Color(0xFF171008)
    val Blue = Color(0xFF58A6FF)
    val Green = Color(0xFF3FB950)
    val Red = Color(0xFFF85149)
    val Yellow = Color(0xFFD29922)
}

private val SunsetColorScheme = darkColorScheme(
    primary = SunsetColors.Amber,
    onPrimary = SunsetColors.OnAmber,
    primaryContainer = Color(0xFF3A2A08),
    onPrimaryContainer = Color(0xFFFBBF24),
    secondary = SunsetColors.Blue,
    onSecondary = Color(0xFF0D1117),
    secondaryContainer = Color(0xFF12283F),
    onSecondaryContainer = Color(0xFFA5D6FF),
    tertiary = SunsetColors.SunsetOrange,
    onTertiary = SunsetColors.OnAmber,
    background = SunsetColors.Background,
    onBackground = SunsetColors.TextPrimary,
    surface = SunsetColors.Surface,
    onSurface = SunsetColors.TextPrimary,
    surfaceVariant = SunsetColors.SurfaceVariant,
    onSurfaceVariant = SunsetColors.TextMuted,
    outline = SunsetColors.Outline,
    outlineVariant = Color(0xFF21262D),
    error = SunsetColors.Red,
    onError = Color(0xFF0D1117),
    errorContainer = Color(0xFF3D1414),
    onErrorContainer = Color(0xFFFFA198),
)

private val SunsetTypography = Typography(
    titleLarge = TextStyle(fontWeight = FontWeight.Bold, fontSize = 20.sp, lineHeight = 26.sp),
    titleMedium = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 22.sp),
    titleSmall = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 19.sp),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 20.sp),
    bodySmall = TextStyle(fontSize = 12.5.sp, lineHeight = 17.sp),
    labelMedium = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 12.sp, lineHeight = 16.sp),
    labelSmall = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 11.sp, lineHeight = 14.sp),
)

/** 로그·본문 표시용 고정폭 스타일. */
val MonoStyle = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontSize = 12.sp,
    lineHeight = 16.sp,
)

@Composable
fun SunsetGatewayTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = SunsetColorScheme,
        typography = SunsetTypography,
        shapes = Shapes(
            small = RoundedCornerShape(8.dp),
            medium = RoundedCornerShape(12.dp),
            large = RoundedCornerShape(16.dp),
        ),
        content = content,
    )
}
