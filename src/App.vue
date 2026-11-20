<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { useColorMode } from "@vueuse/core";
import { useI18n } from "vue-i18n";
import { desktop, type DesktopConfig } from "./api/desktop";
import { useAppTheme } from "./composables/useAppTheme";
import { useNotify, useToastBlurDismiss } from "./composables/useNotify";
import { useStartupUpdateCheck } from "./composables/useUpdater";
import OverlayScrollbar from "./components/OverlayScrollbar.vue";
import appIconColor from "./assets/app-icon-color.png";

/** Windows 标题栏图标用彩色应用 logo，与彩色托盘一致；macOS/Linux 保持六边形 */
const isWindows = navigator.platform.toUpperCase().includes("WIN");

/**
 * 明暗主题：Nuxt UI 的组件样式跟着 html 上的 .dark 类走，
 * 而 @vueuse/core 的 useColorMode 默认就是往 <html> 写 class，
 * 两者天然对齐。这里只负责应用逻辑，偏好来源是后端配置
 * （settings.theme），由 useAppTheme 统一watch并应用。
 */
const colorMode = useColorMode();
const { t } = useI18n();
const notify = useNotify();

/** 配置快照：App 层只需要 theme（语言等由页面组件各自消费） */
const config = ref<DesktopConfig | null>(null);
useAppTheme(config);

/**
 * 头部明暗切换按钮：按当前实际生效的主题取反（而非配置值取反——
 * "跟随系统"时取反也要落在一个确定的主题上），并持久化到配置。
 */
function toggleColorMode() {
  const dark = colorMode.value === "dark";
  void desktop.setTheme(dark ? "light" : "dark").then((c) => (config.value = c));
}

/** 配置变更监听的取消函数；卸载时解绑 */
let offConfigChanged: (() => void) | null = null;
/** Cmd+Q 二次确认提示监听的取消函数 */
let offQuitConfirmHint: (() => void) | null = null;
/** 窗口失焦关闭限时 toast 的解绑函数 */
let offToastBlur: (() => void) | null = null;

/**
 * Ctrl/Cmd+W 关闭主窗口：等价于点标题栏 X（托盘常驻语义 = 隐藏）。
 * Windows 没有应用菜单预定义项的 Cmd+W（托盘菜单的快捷键只对菜单生效），
 * 必须由前端监听补齐；macOS 原生 Cmd+W 走菜单 performClose，
 * WebView 收不到时无副作用，收到时重复隐藏也无害，保持与弹窗同款写法。
 */
function onWindowKeydown(event: KeyboardEvent) {
  if (event.key === "w" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void desktop.hideMainWindow();
  }
}

onMounted(() => {
  void desktop
    .getConfig()
    .then((c) => (config.value = c))
    .catch(() => {});
  offConfigChanged = desktop.onConfigChanged(() => {
    void desktop
      .getConfig()
      .then((c) => (config.value = c))
      .catch(() => {});
  });
  // Cmd+Q 首次按下：toast 提示「再按一次确认退出」；窗口期 3 秒由 Rust 侧控制
  offQuitConfirmHint = desktop.onQuitConfirmHint(() => {
    notify("info", t("tray.quitConfirmHint"), { duration: 3000 });
  });
  // 窗口失焦时主动清掉限时 toast：WebView 后台节流会让自动关闭计时器失效
  offToastBlur = useToastBlurDismiss();
  // Ctrl/Cmd+W 关闭主窗口（见 onWindowKeydown 注释）
  window.addEventListener("keydown", onWindowKeydown);
  // 启动自动检测更新（延迟 5s 静默执行）：发现新版本时 toast 提示并提供
  // 「立即更新」按钮；内部有模块级守卫，整个生命周期只检测一次
  useStartupUpdateCheck();
});

onBeforeUnmount(() => {
  offConfigChanged?.();
  offQuitConfirmHint?.();
  offToastBlur?.();
  window.removeEventListener("keydown", onWindowKeydown);
});
</script>

<template>
  <!-- UApp 提供 toast / tooltip 等全局浮层的挂载点，必须包在最外层；
       toast 固定在窗口顶部居中；progress: false 关掉 toast 底部的倒计时进度条 -->
  <UApp :toaster="{ position: 'top-center', progress: false }">
    <!--
      整窗布局：header 固定高度，内容区交给 OverlayScrollbar 滚动。
      原来 sticky header + body 滚动的结构会暴露 body 的经典滚动条
      （系统「始终显示滚动条」时永驻且占内容宽度），改为组件内滚动后
      用 macOS 原生风格的覆盖式滑块替代。
    -->
    <div class="flex h-screen flex-col bg-default text-default">
      <!--
        macOS 用 Overlay 标题栏（原生红绿灯悬浮在内容上，无标题文字）。
        标题水平居中：absolute + inset-x-0 + 居中布局，与 macOS 原生窗口
        标题习惯一致；红绿灯悬浮在左上角，不占布局空间。
        data-tauri-drag-region 只作用于挂载元素本身，按钮不挂以免吞掉点击。
      -->
      <header
        class="relative z-10 h-10 shrink-0 border-b border-default bg-default/80 backdrop-blur"
        data-tauri-drag-region
      >
        <div
          class="pointer-events-none absolute inset-x-0 inset-y-0 flex items-center justify-center gap-1.5 text-sm font-semibold select-none"
          data-tauri-drag-region
        >
          <!-- Windows 用彩色应用图标（与托盘同源）；其余平台保持六边形 -->
          <img v-if="isWindows" :src="appIconColor" alt="" class="size-4" draggable="false" />
          <UIcon v-else name="i-lucide-hexagon" class="size-4 text-primary" />
          Zoro
        </div>

        <div class="absolute inset-y-0 right-2 flex items-center">
          <UButton
            :icon="colorMode === 'dark' ? 'i-lucide-sun' : 'i-lucide-moon'"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="colorMode === 'dark' ? t('app.toLightMode') : t('app.toDarkMode')"
            @click="toggleColorMode"
          />
        </div>
      </header>

      <!-- 内容滚动区：覆盖式滚动条默认隐藏，悬停/滚动时半透明淡入 -->
      <OverlayScrollbar class="w-full flex-1">
        <main class="w-full px-4 py-6">
          <RouterView />
        </main>
      </OverlayScrollbar>
    </div>
  </UApp>
</template>
