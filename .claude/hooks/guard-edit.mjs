// PreToolUse(Edit / Write など): 触ってはいけないファイルの編集を止める
import { appliedMigrations, deny, isSecretFile, migrationReason, readInput, relPath, SECRET_REASON } from './lib.mjs'

const input = await readInput()
const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path
const rel = file && relPath(file)
if (!rel) process.exit(0)

if (isSecretFile(rel)) deny(SECRET_REASON)

if (appliedMigrations().includes(rel)) deny(migrationReason(rel))
