/**
 * 各主题的标题栏底色：系统窗口按钮 overlay 只能在建窗时给纯色，必须与主题样式表里的标题栏一致。
 * main.cjs 与 dev/mock-main.cjs 共用，避免两处各写一份。
 */
'use strict'

const THEME_CHROME = {
  pixel: { color: '#eef0f0', symbolColor: '#141817' },
  glass: { color: '#F4F2EC', symbolColor: '#111111' },
  arknights: { color: '#232526', symbolColor: '#E8E8E8' },
  endfield: { color: '#161616', symbolColor: '#EDEDED' },
}

module.exports = { THEME_CHROME, chromeFor: (theme) => THEME_CHROME[theme] ?? THEME_CHROME.arknights }
