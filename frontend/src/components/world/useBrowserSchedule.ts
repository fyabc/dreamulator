import { useState } from 'react'
import { parseBuildSeed } from '../../projects/browserSchedule'

export function useBrowserSchedule() {
  const [mode, setMode] = useState('')
  const [text, setText] = useState('')
  const seed = parseBuildSeed(text)
  const options = { force: mode === 'force', start_layer: mode && mode !== 'force' ? mode : undefined, seed: seed ?? undefined }
  return { mode, setMode, text, setText, options, invalid: seed === null, custom: !!mode || seed != null,
    reset() { setMode(''); setText('') } }
}
