import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAskUserQuestionElicitationRequest } from '../../src/acp/ask-form.js'

test('buildAskUserQuestionElicitationRequest: returns null for missing, invalid, or empty payloads', () => {
  assert.equal(buildAskUserQuestionElicitationRequest({ sessionId: 's1', rawPayload: null }), null)
  assert.equal(buildAskUserQuestionElicitationRequest({ sessionId: 's1', rawPayload: 'not-json' }), null)
  assert.equal(buildAskUserQuestionElicitationRequest({ sessionId: 's1', rawPayload: JSON.stringify({}) }), null)
  assert.equal(
    buildAskUserQuestionElicitationRequest({
      sessionId: 's1',
      rawPayload: JSON.stringify({ questions: [{ question: 'Missing options', options: [] }] })
    }),
    null
  )
})

test('buildAskUserQuestionElicitationRequest: formats single question with deduplicated options and Other field', () => {
  const req = buildAskUserQuestionElicitationRequest({
    sessionId: 's-single',
    rawPayload: JSON.stringify({
      questions: [
        {
          header: 'Scope',
          question: 'Which scope do you prefer?',
          options: [
            { label: 'Minimal', description: 'Keep it small' },
            { label: 'Minimal', description: 'Duplicate label' },
            { label: 'Full' }
          ]
        }
      ]
    })
  })

  assert.ok(req)
  assert.equal(req.mode, 'form')
  assert.ok('sessionId' in req)
  assert.equal(req.sessionId, 's-single')
  assert.equal('toolCallId' in req, false)
  assert.equal(req.message, 'Which scope do you prefer?')

  const props = (req as { requestedSchema: { properties: Record<string, any> } }).requestedSchema.properties
  assert.equal(props.q_0.type, 'string')
  assert.equal(props.q_0.title, 'Scope')
  assert.equal('description' in props.q_0, false)
  assert.deepEqual(props.q_0.oneOf, [
    { const: 'Minimal', title: 'Minimal', description: 'Keep it small' },
    { const: 'Full', title: 'Full' }
  ])
  assert.equal(props.q_0_other.type, 'string')
  assert.equal(props.q_0_other.title, 'Other')
  assert.match(props.q_0_other.description, /option you chose above/)
})

test('buildAskUserQuestionElicitationRequest: formats multi-question with multiSelect and toolCallId', () => {
  const req = buildAskUserQuestionElicitationRequest({
    sessionId: 's-multi',
    toolCallId: 'tc-42',
    rawPayload: JSON.stringify({
      questions: [
        {
          header: 'Mode',
          question: 'Pick execution mode?',
          multiSelect: false,
          options: [{ label: 'Ask' }, { label: 'Bypass' }]
        },
        {
          header: 'Checks',
          question: 'Which checks should run?',
          multiSelect: true,
          options: [{ label: 'Lint', description: 'Run ESLint' }, { label: 'Test' }]
        }
      ]
    })
  })

  assert.ok(req)
  assert.equal((req as { toolCallId?: string }).toolCallId, 'tc-42')
  assert.equal(req.message, 'Please answer the following questions.')

  const props = (req as { requestedSchema: { properties: Record<string, any> } }).requestedSchema.properties
  assert.equal(props.q_0.type, 'string')
  assert.equal(props.q_0.description, 'Pick execution mode?')
  assert.equal(props.q_1.type, 'array')
  assert.equal(props.q_1.title, 'Checks')
  assert.equal(props.q_1.description, 'Which checks should run?')
  assert.deepEqual(props.q_1.items, {
    anyOf: [
      { const: 'Lint', title: 'Lint', description: 'Run ESLint' },
      { const: 'Test', title: 'Test' }
    ]
  })
  assert.match(props.q_1_other.description, /add to your selection above/)
})
