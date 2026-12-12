const { EventEmitter } = require('events');

jest.mock('https', () => ({ request: jest.fn() }));
const https = require('https');

const { callZaiApi } = require('../src/index');

function respondWithJson(completion) {
  const sent = {};
  https.request.mockImplementation((options, onResponse) => {
    sent.options = options;
    const request = new EventEmitter();
    request.setTimeout = jest.fn();
    request.write = body => { sent.body = JSON.parse(body); };
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-type': 'application/json' };
      onResponse(response);
      response.emit('data', Buffer.from(JSON.stringify(completion)));
      response.emit('end');
    };
    return request;
  });
  return sent;
}

describe('non-streaming chat completions', () => {
  afterEach(() => https.request.mockReset());

  test('requests JSON and returns a complete review', async () => {
    const sent = respondWithJson({
      choices: [{ message: { content: 'No concrete issues.' }, finish_reason: 'stop' }],
    });

    await expect(callZaiApi('key', 'review-initial', 'system', 'patch', { stream: false }))
      .resolves.toBe('No concrete issues.');
    expect(sent.body.stream).toBe(false);
    expect(sent.options.headers.Accept).toBe('application/json');
  });

  test('rejects a truncated JSON completion instead of posting a partial review', async () => {
    respondWithJson({
      choices: [{ message: { content: 'Partial finding' }, finish_reason: 'length' }],
    });

    await expect(callZaiApi('key', 'review-initial', 'system', 'patch', { stream: false }))
      .rejects.toMatchObject({ code: 'ZAI_OUTPUT_LIMIT' });
  });
});
