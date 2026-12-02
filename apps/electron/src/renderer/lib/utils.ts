import { createCn } from 'cn/config'

// Keep custom text sizes separate from text colors. Without this extension,
// merging `text-ui-body text-ui-ink` drops the size and inherits the parent's.
export const cn = createCn({
  extend: {
    classGroups: {
      'font-size': [{ text: ['ui-caption', 'ui-body', 'ui-section', 'ui-dialog', 'ui-title'] }]
    }
  }
})
