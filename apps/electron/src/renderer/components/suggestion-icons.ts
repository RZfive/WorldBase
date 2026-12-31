import type { SuggestionType } from '../../shared/daily-suggestion-types.js'
import type { UiIconName } from '../lib/ui-icons'

export const suggestionTypeIcons: Record<SuggestionType, UiIconName> = {
  'new-idea': 'rocket', 'improve-project': 'wrench', 'learn-question': 'brain',
  automation: 'zap', 'feature-tip': 'wand', 'data-insight': 'database'
}
