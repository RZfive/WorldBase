import type { InjectionKey } from "vue";

export interface DialogFrameContext {
  close: () => void;
  restoreFocus: () => void;
  canDismissWithEscape: () => boolean;
}

export const dialogFrameKey: InjectionKey<DialogFrameContext> = Symbol(
  "WorldBaseDialogFrame",
);
