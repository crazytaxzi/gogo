import { validId, validPeer } from './settings.mjs';
const latest = '2025-11-25';
const record = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const nonempty = value => typeof value === 'string' && /\S/.test(value);
const only = (value, names) => record(value) && Object.keys(value).every(key => names.includes(key));
const object = (properties, required) => ({type:'object', properties, required, additionalProperties:false});

const ref = {
  type:'string',
  pattern:'^(?:host|remote)\\.(?!(?:host|remote)\\.)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*$',
  description:'Use host for this machine or remote for its peer, followed by the tool ID.'
};
const args = {type:'object'};
const operationId = {type:'string', pattern:'^[A-Za-z0-9_-]{1,128}$'};
function makeSchemas(machines,searchLimit) {
const target = {type:'string', enum:machines};
const writeFields = {ref, args, operationId, target};
const writeRequired = ['ref', 'operationId', 'target'];
const schemas = {
  search: object({query:{type:'string',pattern:'\\S'}, limit:{type:'integer',minimum:1,maximum:50,default:searchLimit}}, ['query']),
  describe: object({ref}, ['ref']),
  read: object({ref, args}, ['ref']),
  run: object(writeFields, writeRequired),
  define: {
    ...object({...writeFields, mode:{type:'string', enum:['describe','read','run'], default:'describe'}}, ['ref']),
    oneOf:[
      object({ref, mode:{const:'describe'}}, ['ref']),
      object({ref, args, mode:{const:'read'}}, ['ref','mode']),
      object({...writeFields, mode:{const:'run'}}, [...writeRequired,'mode'])
    ]
  }
};
return schemas;
}
const descriptions = {
  search:'Find ready capabilities.',
  describe:'Inspect a capability and its current input schema.',
  read:'Invoke a read-only capability.',
  run:'Run a write on the named physical target. Reuse the operation ID only for identical retries.',
  define:'Describe by default. Select read or run to invoke. Run requires a physical target and operation ID.'
};

// Only the schema vocabulary used by the public tools above is evaluated here.
// The selected local handler validates its own nested arguments.
function accepts(schema, value) {
  if (Object.hasOwn(schema,'const')) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === 'string') return nonempty(value) && new RegExp(schema.pattern).test(value);
  if (schema.type === 'integer') return Number.isSafeInteger(value) &&
    value >= schema.minimum && value <= schema.maximum;
  if (schema.type !== 'object' || !record(value)) return false;
  if (!schema.properties) return true;
  return schema.required.every(key => Object.hasOwn(value,key)) &&
    Object.keys(value).every(key => Object.hasOwn(schema.properties,key) &&
      accepts(schema.properties[key],value[key])) &&
    (!schema.oneOf || schema.oneOf.filter(branch => accepts(branch,value)).length === 1);
}

function toolResult(value, isError = false) {
  return {
    content:[{type:'text', text:JSON.stringify(value)}],
    structuredContent:value,
    ...(isError ? {isError:true} : {})
  };
}

export function createProtocol({machine, getPeerId = () => '', title = machine, searchLimit = 3, compact = false, dispatch}) {
  if (!validId(machine) || typeof getPeerId !== 'function' || typeof compact !== 'boolean' || typeof dispatch !== 'function') {
    throw Object.assign(new Error('Invalid protocol configuration'), {code:'INVALID_CONFIG'});
  }
  const names = compact ? ['search','define'] : ['search','describe','read','run'];
  function currentTools() {
    const peerId = getPeerId();
    const schemas = makeSchemas(validPeer(machine,peerId) ? [machine,peerId] : [machine],searchLimit);
    return names.map(key => ({
      name:'capabilities.' + key, description:descriptions[key], inputSchema:schemas[key]
    }));
  }
  let state = 'new';

  return async message => {
    const invalid = {jsonrpc:'2.0', id:null, error:{code:-32600, message:'Invalid Request'}};
    if (!only(message,['jsonrpc','id','method','params']) || message.jsonrpc !== '2.0' ||
        !nonempty(message.method)) return invalid;
    const {id, method, params = {}} = message;
    const notification = !Object.hasOwn(message,'id');
    if (!notification && typeof id !== 'string' && !Number.isSafeInteger(id)) return invalid;
    const respond = result => ({jsonrpc:'2.0', id, result});
    const fail = (code, message) => ({jsonrpc:'2.0', id, error:{code,message}});
    const badParams = () => fail(-32602,'Invalid params');
    if (!record(params) || (Object.hasOwn(params,'_meta') && !record(params._meta))) {
      return notification ? undefined : badParams();
    }
    if (notification) {
      if (state === 'initializing' && method === 'notifications/initialized' && only(params,['_meta'])) {
        state = 'ready';
      }
      return;
    }
    if (method === 'ping') return only(params,['_meta']) ? respond({}) : badParams();
    if (method === 'initialize') {
      if (state !== 'new') return fail(-32600,'Already initialized');
      const {protocolVersion, capabilities, clientInfo} = params;
      if (!only(params,['protocolVersion','capabilities','clientInfo','_meta']) ||
          !nonempty(protocolVersion) || !record(capabilities) || !record(clientInfo) ||
          !nonempty(clientInfo.name) || !nonempty(clientInfo.version)) return badParams();
      state = 'initializing';
      return respond({
        protocolVersion:protocolVersion === '2025-06-18' ? protocolVersion : latest,
        capabilities:{tools:{}},
        serverInfo:{name:'Twin ' + machine, title, version:'0.1.0'}
      });
    }
    if (state !== 'ready') return fail(-32002,'Server not initialized');
    if (method === 'tools/list') {
      return only(params,['_meta']) ? respond({tools:structuredClone(currentTools())}) : badParams();
    }
    if (method !== 'tools/call') return fail(-32601,'Method not found');
    if (!only(params,['name','arguments','_meta'])) return badParams();
    const tool = currentTools().find(item => item.name === params.name);
    if (!tool || !accepts(tool.inputSchema, params.arguments)) return badParams();
    try {
      const result = await dispatch(tool.name, params.arguments);
      if (!record(result)) return fail(-32603,'Internal error');
      return respond(toolResult(result));
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
        ? error.code : 'TOOL_ERROR';
      return respond(toolResult({code},true));
    }
  };
}
