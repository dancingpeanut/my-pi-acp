import type { CreateElicitationRequest, ElicitationPropertySchema, EnumOption } from '@agentclientprotocol/sdk'

export const ASK_FORM_INPUT_TITLE = '__pi_acp_ask_user_question_v1__'
export const ASK_FORM_FALLBACK_TOKEN = '__pi_acp_ask_fallback__'

type TitledEnumOption = EnumOption & { description?: string }

interface ParsedAskQuestion {
  question: string
  header?: string
  multiSelect?: boolean
  options: Array<{ label: string; description?: string }>
}

function parseAskFormPayload(raw: string | null): ParsedAskQuestion[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const rawQuestions = parsed && typeof parsed === 'object' ? (parsed as { questions?: unknown }).questions : undefined
  if (!Array.isArray(rawQuestions)) return []

  const result: ParsedAskQuestion[] = []
  for (const item of rawQuestions) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const question = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!question || !Array.isArray(rec.options)) continue

    const options: Array<{ label: string; description?: string }> = []
    for (const rawOpt of rec.options) {
      if (!rawOpt || typeof rawOpt !== 'object') continue
      const opt = rawOpt as Record<string, unknown>
      const label = typeof opt.label === 'string' ? opt.label.trim() : ''
      if (!label) continue
      const description = typeof opt.description === 'string' ? opt.description.trim() : undefined
      options.push({ label, ...(description ? { description } : {}) })
    }
    if (options.length === 0) continue

    const header = typeof rec.header === 'string' ? rec.header.trim() : undefined
    result.push({
      question,
      ...(header ? { header } : {}),
      ...(typeof rec.multiSelect === 'boolean' ? { multiSelect: rec.multiSelect } : {}),
      options
    })
  }
  return result
}

export function buildAskUserQuestionElicitationRequest(params: {
  sessionId: string
  toolCallId?: string | null
  rawPayload: string | null
}): CreateElicitationRequest | null {
  const questions = parseAskFormPayload(params.rawPayload)
  if (questions.length === 0) return null

  const single = questions.length === 1
  const properties: Record<string, ElicitationPropertySchema> = {}

  questions.forEach((q, index) => {
    const seen = new Set<string>()
    const enumOptions: TitledEnumOption[] = []
    for (const opt of q.options) {
      if (seen.has(opt.label)) continue
      seen.add(opt.label)
      enumOptions.push({
        const: opt.label,
        title: opt.label,
        ...(opt.description ? { description: opt.description } : {})
      })
    }

    const title = q.header || undefined
    const description = single ? undefined : q.question
    properties[`q_${index}`] = q.multiSelect
      ? {
          type: 'array',
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          items: { anyOf: enumOptions }
        }
      : {
          type: 'string',
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          oneOf: enumOptions
        }

    properties[`q_${index}_other`] = {
      type: 'string',
      title: 'Other',
      description: q.multiSelect
        ? 'Type your own answer to add to your selection above (optional).'
        : 'Type your own answer, or add a note to the option you chose above (optional).'
    }
  })

  return {
    mode: 'form',
    sessionId: params.sessionId,
    ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    message: single ? questions[0].question : 'Please answer the following questions.',
    requestedSchema: {
      type: 'object',
      properties
    }
  }
}
