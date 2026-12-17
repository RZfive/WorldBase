import { computed, inject, provide, toValue, type InjectionKey, type MaybeRefOrGetter, type Ref } from 'vue'

const pageInteractionKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('page interaction')
const alwaysInteractive = computed(() => true)

export function usePageInteraction (): Readonly<Ref<boolean>> {
  return inject(pageInteractionKey, alwaysInteractive)
}

export function providePageInteraction (visible: MaybeRefOrGetter<boolean>): Readonly<Ref<boolean>> {
  const parent = usePageInteraction()
  const interactive = computed(() => parent.value && toValue(visible))
  provide(pageInteractionKey, interactive)
  return interactive
}
