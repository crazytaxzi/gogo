import { validId, validPeer } from './settings.mjs';
const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18'];
const supportedVersions = [modernVersion, ...legacyVersions];
const protocolVersionKey = 'io.modelcontextprotocol/protocolVersion';
const clientCapabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const clientInfoKey = 'io.modelcontextprotocol/clientInfo';
const serverInfoKey = 'io.modelcontextprotocol/serverInfo';
const requestMetadataKeys = [protocolVersionKey,clientCapabilitiesKey,clientInfoKey];
const maxFrameBytes = 8 * 1024 * 1024;
const responseBudget = {type:'integer',minimum:1024,maximum:maxFrameBytes,
  description:'Maximum UTF-8 bytes in the full JSON-RPC reply, including its newline.'};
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
  search: object({query:{type:'string',pattern:'\\S',maxLength:1024},
    limit:{type:'integer',minimum:1,maximum:50,default:searchLimit},
    offset:{type:'integer',minimum:0,maximum:50,default:0}, maxResponseBytes:responseBudget}, ['query']),
  describe: object({ref}, ['ref']),
  read: object({ref, args, maxResponseBytes:responseBudget}, ['ref']),
  run: object(writeFields, writeRequired),
  define: {
    ...object({...writeFields, maxResponseBytes:responseBudget,
      mode:{type:'string', enum:['describe','read','run'], default:'describe'}}, ['ref']),
    oneOf:[
      object({ref, mode:{const:'describe'}}, ['ref']),
      object({ref, args, maxResponseBytes:responseBudget, mode:{const:'read'}}, ['ref','mode']),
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
  if (schema.type === 'string') return nonempty(value) && value.isWellFormed() &&
    value.length <= (schema.maxLength ?? Infinity) && new RegExp(schema.pattern).test(value);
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
  const text = JSON.stringify(value);
  const structuredContent = JSON.parse(text);
  if (!record(structuredContent)) throw new TypeError('Expected a JSON object');
  return {
    content:[{type:'text', text}],
    structuredContent,
    ...(isError ? {isError:true} : {})
  };
}

const implementation = value => record(value) && nonempty(value.name) && nonempty(value.version);
const fitsFrame = (response,bytes) => Buffer.byteLength(JSON.stringify(response),'utf8') + 1 <= bytes;
const localNextActions = {
  WINDOWS_REQUIRED:'Run this capability locally on Windows.',
  WINDOWS_PROVIDER_REQUIRED:'Use the complete Windows service package with its bundled runtime.',
  TOOL_NOT_FOUND:'Search for a ready capability on this installation or inspect its catalog.',
  TOOL_DISABLED:'Inspect the catalog entry and enable it if it is needed.',
  CONFLICT:'Refresh the capability description and inspect the conflicting state before retrying.'
};

function peerDiagnostic(code, ref, machine, getPeerObservation) {
  let observation;
  try { observation = getPeerObservation(); } catch { /* An unreadable observation has unknown freshness. */ }
  const peer = validPeer(machine,observation?.machine) ? observation.machine : null;
  const observedAt = typeof observation?.lastSeen === 'string' ? Date.parse(observation.lastSeen) : NaN;
  const ageMs = Date.now() - observedAt;
  const freshness = Number.isSafeInteger(ageMs) && ageMs >= 0 && peer
    ? {status:observation.connected ? 'fresh' : 'stale', observedAt:new Date(observedAt).toISOString(), ageMs}
    : {status:'unknown', observedAt:null, ageMs:null};
  const reason = code === 'PEER_CAPABILITY_UNAVAILABLE' ? code
    : peer ? 'PEER_LINK_UNAVAILABLE' : 'PEER_NOT_IDENTIFIED';
  const nextAction = {
    PEER_CAPABILITY_UNAVAILABLE:'Use remote.mcp.heart to inspect the peer or connect directly to that installation for this capability.',
    PEER_LINK_UNAVAILABLE:'Check the authenticated peer link and refresh its heartbeat before retrying.',
    PEER_NOT_IDENTIFIED:'Check the local peer configuration and enrollment, then retry once the peer is identified.'
  }[reason];
  return {code, machine:peer, ref, freshness, reason, nextAction};
}

export function createProtocol({machine, getPeerId = () => '', getPeerObservation = () => ({machine:getPeerId()}),
  title = machine, searchLimit = 3, compact = false, dispatch}) {
  if (!validId(machine) || typeof getPeerId !== 'function' || typeof getPeerObservation !== 'function' ||
      typeof compact !== 'boolean' || typeof dispatch !== 'function') {
    throw Object.assign(new Error('Invalid protocol configuration'), {code:'INVALID_CONFIG'});
  }
  const names = compact ? ['search','define'] : ['search','describe','read','run'];
  const serverInfo = () => ({name:'Twin ' + machine, title, version:'0.1.0'});
  const capabilities = () => ({tools:{}});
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
    const fail = (code, message, data) => {
      const error = {code,message,...(data && {data})};
      const response = {jsonrpc:'2.0',id,error};
      return fitsFrame(response,maxFrameBytes) ? response : {...response,id:null};
    };
    const badParams = () => fail(-32602,'Invalid params');
    if (!record(params) || (Object.hasOwn(params,'_meta') && !record(params._meta))) {
      return notification ? undefined : badParams();
    }
    const meta = params._meta ?? {};
    const modern = method === 'server/discover' || requestMetadataKeys.some(key => Object.hasOwn(meta,key));
    if (notification) {
      if (!modern && state === 'initializing' && method === 'notifications/initialized' && only(params,['_meta'])) {
        state = 'ready';
      }
      return;
    }
    if (modern) {
      const requested = meta[protocolVersionKey];
      if (!nonempty(requested) || requested.length > 64 || !record(meta[clientCapabilitiesKey]) ||
          (Object.hasOwn(meta,clientInfoKey) && !implementation(meta[clientInfoKey]))) return badParams();
      if (requested !== modernVersion) return fail(-32022,'Unsupported protocol version',{
        supported:[...supportedVersions],requested
      });
    }
    const complete = result => ({jsonrpc:'2.0', id, result:modern
      ? {resultType:'complete', ...result, _meta:{[serverInfoKey]:serverInfo()}} : result});
    const respond = result => {
      const response = complete(result);
      return fitsFrame(response,maxFrameBytes) ? response : fail(-32603,'Response exceeds frame limit');
    };
    const cache = modern ? {ttlMs:0,cacheScope:'private'} : {};
    if (method === 'server/discover') return only(params,['_meta'])
      ? respond({supportedVersions:[...supportedVersions],capabilities:capabilities(),...cache}) : badParams();
    if (method === 'ping') return only(params,['_meta']) ? respond({}) : badParams();
    if (!modern && method === 'initialize') {
      if (state !== 'new') return fail(-32600,'Already initialized');
      const {protocolVersion, capabilities:clientCapabilities, clientInfo} = params;
      if (!only(params,['protocolVersion','capabilities','clientInfo','_meta']) ||
          !nonempty(protocolVersion) || !record(clientCapabilities) || !implementation(clientInfo)) return badParams();
      const response = respond({
        protocolVersion:legacyVersions.includes(protocolVersion) ? protocolVersion : legacyVersions[0],
        capabilities:capabilities(),
        serverInfo:serverInfo()
      });
      if (response.result) state = 'initializing';
      return response;
    }
    if (!modern && state !== 'ready') return fail(-32002,'Server not initialized');
    if (method === 'tools/list') {
      return only(params,['_meta']) ? respond({tools:structuredClone(currentTools()),...cache}) : badParams();
    }
    if (method !== 'tools/call') return fail(-32601,'Method not found');
    if (!only(params,['name','arguments','_meta'])) return badParams();
    const tool = currentTools().find(item => item.name === params.name);
    if (!tool || !accepts(tool.inputSchema, params.arguments)) return badParams();
    const {maxResponseBytes = maxFrameBytes,...input} = params.arguments;
    const render = (value,isError) => complete(toolResult(value,isError));
    const nextAction = input.operationId
      ? 'Check host.operation.status with the original operation ID.'
      : 'Use a smaller page or byte range, or request a larger response budget.';
    const budgetError = render({code:'RESULT_TOO_LARGE',nextAction},true);
    if (!fitsFrame(budgetError,maxResponseBytes)) {
      return fail(-32602,'Request ID too large for response budget');
    }
    const fitsResponse = value => fitsFrame(render(value),maxResponseBytes);
    try {
      const result = await dispatch(tool.name, input, {fitsResponse});
      if (!record(result)) return fail(-32603,'Internal error');
      const response = render(result);
      return fitsFrame(response,maxResponseBytes) ? response : budgetError;
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
        ? error.code : 'TOOL_ERROR';
      const {ref} = input;
      let details = {code};
      if (ref?.startsWith('remote.') && ['PEER_UNAVAILABLE','PEER_CAPABILITY_UNAVAILABLE'].includes(code)) {
        details = peerDiagnostic(code,ref,machine,getPeerObservation);
      } else if (ref?.startsWith('host.') && Object.hasOwn(localNextActions,code)) {
        const freshness = {status:'fresh',observedAt:new Date().toISOString(),ageMs:0};
        details = {code,machine,ref,freshness,reason:code,nextAction:localNextActions[code]};
      }
      const response = render(details,true);
      return fitsFrame(response,maxResponseBytes) ? response : budgetError;
    }
  };
}
