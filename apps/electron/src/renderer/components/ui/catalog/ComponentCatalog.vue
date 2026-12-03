<script setup lang="ts">
import { computed, ref } from "vue";
import { MoonIcon as LucideMoonIcon, SunIcon as LucideSunIcon, ArrowRightIcon as LucideArrowRightIcon, ChevronDownIcon as LucideChevronDownIcon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const MoonIcon = superellipseIcon(LucideMoonIcon)
const SunIcon = superellipseIcon(LucideSunIcon)
const ArrowRightIcon = superellipseIcon(LucideArrowRightIcon)
const ChevronDownIcon = superellipseIcon(LucideChevronDownIcon)
import { Button } from "../button";
import { Input } from "../input";
import { FormField } from "../field";
import { Textarea } from "../textarea";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../select";
import { Badge } from "../badge";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "../card";
import { Separator } from "../separator";
import { Skeleton } from "../skeleton";
import { Switch } from "../switch";
import { Checkbox } from "../checkbox";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../tabs";
import { Popover, PopoverContent, PopoverTrigger } from "../popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../tooltip";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../collapsible";
import { ScrollArea } from "../scroll-area";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
} from "../dialog";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "../alert-dialog";
import { applyThemePreference, type ResolvedTheme } from "../../../utils/theme";

const theme = ref<ResolvedTheme>(
  document.documentElement.dataset.theme === "light" ? "light" : "dark",
);
const text = ref("WorldBase");
const notes = ref("任务完成后发送通知，保留最近 7 天的执行记录。");
const mode = ref("balanced");
const enabled = ref(true);
const checked = ref(true);
const query = ref("");
const saved = ref(false);
const dialogOpen = ref(false);
const moduleNames: Record<string, string> = {
  app: "应用外壳",
  chat: "聊天",
  settings: "设置",
  launchpad: "启动台",
  workspace: "工作区",
  studio: "图像工作室",
  viewer: "源码查看",
  root: "应用入口",
};
const paths = Object.keys(import.meta.glob("/src/**/*.vue")).filter(
  (path) => !path.includes("/components/ui/"),
);
const components = paths
  .map((path) => {
    const module =
      path === "/src/App.vue"
        ? "root"
        : path.split("/components/")[1]?.split("/")[0] || "root";
    return {
      path,
      name: path.split("/").pop()!.replace(".vue", ""),
      module: moduleNames[module] || module,
    };
  })
  .sort(
    (a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name),
  );
const filtered = computed(() =>
  components.filter((item) =>
    `${item.name} ${item.module} ${item.path}`
      .toLowerCase()
      .includes(query.value.toLowerCase()),
  ),
);
function toggleTheme() {
  theme.value = theme.value === "light" ? "dark" : "light";
  applyThemePreference(theme.value);
}
</script>

<template>
  <TooltipProvider>
    <main
      class="h-full overflow-y-auto bg-ui-canvas font-ui text-ui-body tracking-normal text-ui-ink"
    >
      <header class="sticky top-0 z-10 border-0 bg-ui-surface/95">
        <div
          class="mx-auto flex max-w-6xl items-center justify-between gap-6 px-8 py-3.5"
        >
          <div class="flex items-center gap-3">
            <span
              class="flex size-7 items-center justify-center rounded-[var(--ui-radius-sm)] bg-ui-field text-ui-body font-semibold text-ui-accent"
              >W</span
            >
            <div>
              <p class="text-ui-body font-semibold">
                WorldBase
                <span class="mx-2 font-normal text-ui-muted" aria-hidden="true"
                  >/</span
                ><span class="font-normal text-ui-muted">界面组件</span>
              </p>
            </div>
          </div>
          <Tooltip
            ><TooltipTrigger as-child
              ><Button
                variant="outline"
                size="icon"
                :aria-label="theme === 'light' ? '切换深色' : '切换浅色'"
                @click="toggleTheme"
                ><MoonIcon v-if="theme === 'light'" /><SunIcon
                  v-else /></Button></TooltipTrigger
            ><TooltipContent>切换主题</TooltipContent></Tooltip
          >
        </div>
      </header>
      <section class="mx-auto max-w-6xl space-y-5 px-8 py-6">
        <div class="flex flex-wrap items-end justify-between gap-5">
          <div class="max-w-2xl space-y-1.5">
            <h1 class="text-ui-title font-semibold tracking-normal">
              界面组件
            </h1>
            <p class="text-ui-body text-ui-muted">
              基础控件、交互状态与业务组件索引。
            </p>
          </div>
          <Badge variant="outline">{{ components.length }} 个业务组件</Badge>
        </div>
        <Tabs default-value="controls" class="space-y-4">
          <TabsList
            ><TabsTrigger value="controls">基础控件</TabsTrigger
            ><TabsTrigger value="interaction">交互与状态</TabsTrigger
            ><TabsTrigger value="inventory">业务组件清单</TabsTrigger></TabsList
          >
          <TabsContent
            value="controls"
            class="grid items-start gap-ui-section md:grid-cols-2"
          >
            <Card
              ><CardHeader
                ><CardTitle>按钮</CardTitle
                ><CardDescription
                  >操作层级与禁用状态。</CardDescription
                ></CardHeader
              ><CardContent class="flex flex-wrap gap-3"
                ><Button @click="saved = !saved"
                  >{{ saved ? "已保存" : "保存更改" }}<ArrowRightIcon /></Button
                ><Button variant="outline">取消</Button
                ><Button variant="secondary">重置</Button
                ><Button variant="ghost">查看详情</Button
                ><Button variant="destructive">删除</Button
                ><Button disabled>保存</Button></CardContent
              ><CardFooter class="gap-3"
                ><Button size="sm">添加成员</Button
                ><Button size="xs" variant="outline">筛选</Button
                ><Button size="icon" variant="outline" aria-label="更多选项"
                  ><ChevronDownIcon /></Button></CardFooter
            ></Card>
            <Card
              ><CardHeader
                ><CardTitle>输入与选择</CardTitle
                ><CardDescription
                  >文本、选项与多行输入。</CardDescription
                ></CardHeader
              ><CardContent class="grid gap-ui-form">
                <FormField id="project-name" label="项目名称" v-slot="{ id }"
                  ><Input :id="id" v-model="text" placeholder="输入名称"
                /></FormField>
                <FormField id="execution-mode" label="执行方式" v-slot="{ id }">
                  <Select v-model="mode"
                    ><SelectTrigger
                      :id="id"
                      aria-label="执行方式"
                      class="w-full"
                      ><SelectValue placeholder="选择执行方式" /></SelectTrigger
                    ><SelectContent
                      ><SelectItem value="balanced">平衡模式</SelectItem
                      ><SelectItem value="careful">严格模式</SelectItem
                      ><SelectItem value="fast"
                        >快速模式</SelectItem
                      ></SelectContent
                    ></Select
                  >
                </FormField>
                <FormField id="project-notes" label="备注" v-slot="{ id }"
                  ><Textarea :id="id" v-model="notes"
                /></FormField> </CardContent
            ></Card>
            <Card
              ><CardHeader
                ><CardTitle>开关与标记</CardTitle
                ><CardDescription
                  >偏好设置与任务状态。</CardDescription
                ></CardHeader
              ><CardContent class="space-y-4"
                ><label
                  class="flex min-h-8 cursor-pointer items-center justify-between gap-4 text-ui-body text-ui-ink"
                  ><span>完成后通知</span
                  ><Switch v-model="enabled" aria-label="完成后通知" /></label
                ><label
                  class="flex min-h-8 cursor-pointer items-center gap-2.5 text-ui-body text-ui-ink"
                  ><Checkbox v-model="checked" aria-label="保持界面简洁" /><span
                    >保持界面简洁</span
                  ></label
                ><Separator />
                <div class="flex flex-wrap gap-2">
                  <Badge>进行中</Badge><Badge variant="secondary">已完成</Badge
                  ><Badge variant="outline">等待中</Badge
                  ><Badge variant="destructive">需处理</Badge>
                </div></CardContent
              ></Card
            >
            <Card
              ><CardHeader
                ><CardTitle>卡片与加载</CardTitle
                ><CardDescription
                  >内容区块与占位状态。</CardDescription
                ></CardHeader
              ><CardContent
                ><div class="flex items-center gap-4">
                  <Skeleton class="size-12 rounded-md" />
                  <div class="flex-1 space-y-3">
                    <Skeleton class="h-3 w-3/4" /><Skeleton class="h-3 w-1/2" />
                  </div></div></CardContent
              ><CardFooter class="text-ui-caption text-ui-muted"
                >加载态保持内容轮廓，减少界面跳动。</CardFooter
              ></Card
            >
          </TabsContent>
          <TabsContent
            value="interaction"
            class="grid items-start gap-ui-section md:grid-cols-2"
          >
            <Card
              ><CardHeader
                ><CardTitle>弹窗</CardTitle
                ><CardDescription
                  >内容编辑与操作确认。</CardDescription
                ></CardHeader
              ><CardContent class="flex flex-wrap gap-3"
                ><Dialog v-model:open="dialogOpen"
                  ><DialogTrigger as-child
                    ><Button>打开弹窗</Button></DialogTrigger
                  ><DialogContent
                    ><DialogHeader
                      ><DialogTitle>编辑项目</DialogTitle
                      ><DialogDescription
                        >这里的操作仅用于预览，不会修改项目数据。</DialogDescription
                      ></DialogHeader
                    ><Input v-model="text" aria-label="项目名称" /><DialogFooter
                      ><Button variant="outline" @click="dialogOpen = false"
                        >取消</Button
                      ><Button @click="dialogOpen = false"
                        >完成</Button
                      ></DialogFooter
                    ></DialogContent
                  ></Dialog
                ><AlertDialog
                  ><AlertDialogTrigger as-child
                    ><Button variant="outline"
                      >操作确认</Button
                    ></AlertDialogTrigger
                  ><AlertDialogContent
                    ><AlertDialogHeader
                      ><AlertDialogTitle>确认继续？</AlertDialogTitle
                      ><AlertDialogDescription
                        >这是组件预览，不会执行删除或其他数据操作。</AlertDialogDescription
                      ></AlertDialogHeader
                    ><AlertDialogFooter
                      ><AlertDialogCancel>取消</AlertDialogCancel
                      ><AlertDialogAction
                        >确认</AlertDialogAction
                      ></AlertDialogFooter
                    ></AlertDialogContent
                  ></AlertDialog
                ></CardContent
              ></Card
            >
            <Card
              ><CardHeader
                ><CardTitle>浮层与折叠</CardTitle
                ><CardDescription
                  >上下文选项与详细信息。</CardDescription
                ></CardHeader
              ><CardContent class="space-y-5"
                ><Popover
                  ><PopoverTrigger as-child
                    ><Button variant="outline">查看选项</Button></PopoverTrigger
                  ><PopoverContent class="space-y-3"
                    ><p class="text-ui-body font-medium">显示选项</p>
                    <label
                      class="flex items-center justify-between text-ui-body"
                      ><span>完成后通知</span
                      ><Switch
                        v-model="enabled"
                        aria-label="预览通知" /></label></PopoverContent></Popover
                ><Collapsible
                  ><CollapsibleTrigger as-child
                    ><Button variant="ghost" class="w-full justify-between"
                      >执行详情<ChevronDownIcon /></Button></CollapsibleTrigger
                  ><CollapsibleContent
                    ><div
                      class="mt-3 rounded-[var(--ui-radius-control)] bg-ui-field p-4 text-ui-body text-ui-muted"
                    >
                      业务状态保留在对应模块；展开、焦点反馈和基础样式由共享组件负责。
                    </div></CollapsibleContent
                  ></Collapsible
                ></CardContent
              ></Card
            >
          </TabsContent>
          <TabsContent value="inventory" class="space-y-5"
            ><div class="flex items-center justify-between gap-4">
              <Input
                v-model="query"
                class="max-w-sm"
                placeholder="搜索组件名称或模块…"
                aria-label="搜索业务组件"
              /><span class="shrink-0 text-ui-body text-ui-muted"
                >{{ filtered.length }} 个组件</span
              >
            </div>
            <Card
              ><CardContent class="px-0"
                ><ScrollArea class="h-[520px]"
                  ><div
                    v-for="item in filtered"
                    :key="item.path"
                    class="flex items-center justify-between gap-5 border-b border-solid border-border px-6 py-4 last:border-0"
                  >
                    <div class="min-w-0">
                      <p class="text-ui-body font-medium">{{ item.name }}</p>
                      <p
                        class="mt-1 truncate font-mono text-ui-caption text-ui-muted"
                      >
                        {{ item.path }}
                      </p>
                    </div>
                    <Badge variant="outline" class="shrink-0">{{
                      item.module
                    }}</Badge>
                  </div></ScrollArea
                ></CardContent
              ></Card
            ></TabsContent
          >
        </Tabs>
      </section>
    </main>
  </TooltipProvider>
</template>
