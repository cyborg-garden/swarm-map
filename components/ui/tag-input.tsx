'use client'

import { useState, KeyboardEvent } from 'react'
import { X } from 'lucide-react'

type Props = {
  id?: string
  disabled?: boolean
  values: string[]
  onChange: (values: string[]) => void
  placeholder?: string
  validate?: (value: string) => boolean
  renderTag?: (value: string) => string
  /** Told what is in the box as it is typed, and when the box is emptied. */
  onInputChange?: (value: string) => void
}

export function TagInput({ id, disabled, values, onChange, placeholder = 'Add...', validate, renderTag, onInputChange }: Props) {
  const [input, setInputValue] = useState('')
  const setInput = (value: string) => { setInputValue(value); onInputChange?.(value) }

  function addTag() {
    const trimmed = input.trim()
    if (disabled || !trimmed) return
    if (validate && !validate(trimmed)) return
    if (values.includes(trimmed)) return
    onChange([...values, trimmed])
    setInput('')
  }

  function removeTag(index: number) {
    onChange(values.filter((_, i) => i !== index))
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      addTag()
    }
    if (e.key === 'Backspace' && !input && values.length > 0) {
      removeTag(values.length - 1)
    }
  }

  return (
    <div className="flex flex-wrap gap-1.5 p-2 rounded-md border border-[var(--border)] bg-[var(--surface)] min-h-[38px]">
      {values.map((tag, i) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted text-xs font-mono"
        >
          {renderTag ? renderTag(tag) : tag}
          <button
            onClick={() => removeTag(i)}
            disabled={disabled}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <input
        id={id}
        disabled={disabled}
        type="text"
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={addTag}
        placeholder={values.length === 0 ? placeholder : ''}
        className="flex-1 min-w-[120px] bg-transparent text-base md:text-sm outline-none"
      />
    </div>
  )
}
