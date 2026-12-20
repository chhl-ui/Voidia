/** CLI 凭证入口兼容导出（实现位于 `src/runtime/secret-store.ts`，避免 `runtime -> cli` 反向依赖）。 */
export {
  loadApiKey,
  type KeySource,
  type LoadKeyOptions,
  type LoadedKey,
  type SecretDeps,
} from '../runtime/guards/secret-store.ts'
