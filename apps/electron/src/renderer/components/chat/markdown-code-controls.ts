import languageIcons from './code-language-icons.json'

/** Only trusted, static icon paths enter the generated Markdown toolbar. */
export function setCodeCopyState(button: HTMLButtonElement, label: string, copied = false): void {
  button.setAttribute('aria-label', label)
  button.title = label
  const doc = button.ownerDocument
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('data-icon', copied ? 'check' : 'copy')
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', copied ? 'm5 12 4 4L19 6' : 'M9 9h11v11H9z M15 5V3H3v12h2')
  svg.appendChild(path)
  button.replaceChildren(svg)
}

const languageAliases: Record<string, string> = {
  py:'python', python3:'python', js:'javascript', jsx:'javascript', mjs:'javascript', cjs:'javascript',
  ts:'typescript', tsx:'typescript', rs:'rust', golang:'go', cpp:'cplusplus', 'c++':'cplusplus',
  h:'c', html:'html5', xml:'html5', css3:'css', scss:'css', sass:'css', jsonc:'json',
  bash:'gnubash', sh:'gnubash', shell:'gnubash', zsh:'gnubash', ex:'elixir', exs:'elixir', rb:'ruby'
}
const languageTitles: Record<string,string> = {
  python:'Python', javascript:'JavaScript', typescript:'TypeScript', rust:'Rust', go:'Go', c:'C',
  cplusplus:'C++', html5:'HTML', css:'CSS', json:'JSON', gnubash:'Shell', elixir:'Elixir',
  ruby:'Ruby', php:'PHP', swift:'Swift', java:'Java', kotlin:'Kotlin', dart:'Dart', text:'Text', plaintext:'Text', sql:'SQL'
}
export function setCodeLanguageLabel(label: HTMLElement, language: string): void {
  const normalized = language.toLowerCase()
  const key = Object.hasOwn(languageAliases, normalized) ? languageAliases[normalized]! : normalized
  label.textContent = Object.hasOwn(languageTitles, key) ? languageTitles[key]! : language
  label.dataset.language = key
  const svg = label.ownerDocument.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('viewBox','0 0 24 24')
  svg.setAttribute('aria-hidden','true')
  svg.setAttribute('data-language-icon',key)
  const paths = Object.hasOwn(languageIcons, key) ? (languageIcons as Record<string,string[]>)[key] : undefined
  if (paths) {
    svg.setAttribute('fill','currentColor')
    for (const d of paths) {
      const path = label.ownerDocument.createElementNS('http://www.w3.org/2000/svg','path')
      path.setAttribute('d',d)
      svg.appendChild(path)
    }
  } else {
    svg.setAttribute('fill','none')
    svg.setAttribute('stroke','currentColor')
    svg.setAttribute('stroke-width','1.8')
    svg.setAttribute('stroke-linecap','round')
    svg.setAttribute('stroke-linejoin','round')
    const path = label.ownerDocument.createElementNS('http://www.w3.org/2000/svg','path')
    path.setAttribute('d','m8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16')
    svg.appendChild(path)
  }
  label.prepend(svg)
}
