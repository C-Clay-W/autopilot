// Node 模型请求按本机系统规则解析代理；解析和连接交给系统及成熟 HTTP 库。
import { execFile } from "node:child_process";
import { join } from "node:path";
import { Agent, buildConnector, EnvHttpProxyAgent, fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import { SocksClient } from "socks";

const windowsLookup = `
$ErrorActionPreference = 'Stop'
$target = [Uri]([Console]::ReadLine())
$proxy = [System.Net.WebRequest]::GetSystemWebProxy().GetProxy($target)
if ($null -eq $proxy -or $proxy -eq $target) { 'direct://' } else { $proxy.AbsoluteUri }
`;

const macLookup = `
ObjC.import("Foundation");
ObjC.import("CFNetwork");
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const value = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
  const target = $.NSURL.URLWithString(value.stringByTrimmingCharactersInSet($.NSCharacterSet.newlineCharacterSet));
  const settings = $.CFNetworkCopySystemProxySettings();
  // 新版 JXA 把 CFArrayRef 以 [object Ref] 返回，需先转成 NSArray，否则 objectAtIndex 不可用。
  let list = ObjC.castRefToObject($.CFNetworkCopyProxiesForURL(target, settings));
  const first = list.objectAtIndex(0);
  if (ObjC.unwrap(first.objectForKey($.kCFProxyTypeKey)) === "kCFProxyTypeAutoConfigurationURL") {
    const pac = first.objectForKey($.kCFProxyAutoConfigurationURLKey);
    const script = $.NSString.stringWithContentsOfURLEncodingError(pac, $.NSUTF8StringEncoding, null);
    list = ObjC.castRefToObject($.CFNetworkCopyProxiesForAutoConfigurationScript(script, target, null));
  }
  const proxy = ObjC.deepUnwrap(list.objectAtIndex(0));
  if (proxy.kCFProxyTypeKey === "kCFProxyTypeNone") return "direct://";
  const types = {kCFProxyTypeHTTP:"http",kCFProxyTypeHTTPS:"http",kCFProxyTypeSOCKS:"socks5"};
  const host = proxy.kCFProxyHostNameKey;
  if (!host || !types[proxy.kCFProxyTypeKey]) throw Error("Unsupported system proxy");
  return types[proxy.kCFProxyTypeKey] + "://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + proxy.kCFProxyPortNumberKey;
}
`;

const linuxLookup = `
import ctypes as c, sys
try:
    gio = c.CDLL("libgio-2.0.so.0")
except OSError:
    sys.exit(0)
gio.g_proxy_resolver_get_default.restype = c.c_void_p
gio.g_proxy_resolver_lookup.argtypes = [c.c_void_p, c.c_char_p, c.c_void_p, c.c_void_p]
gio.g_proxy_resolver_lookup.restype = c.POINTER(c.c_char_p)
result = gio.g_proxy_resolver_lookup(gio.g_proxy_resolver_get_default(), sys.stdin.buffer.readline().strip(), None, None)
if not result or not result[0]:
    sys.exit(1)
print(result[0].decode())
`;

/** 寻址独立进程只读取目标地址，不继承 Workspace 脚本或请求凭据。 */
function lookup(command:string,args:string[],target:URL,signal?:AbortSignal|null):Promise<string>{
  return new Promise(function start(resolve,reject){
    const child=execFile(command,args,{windowsHide:true,timeout:8_000,maxBuffer:16_384,signal:signal??undefined},function done(error,stdout){
      if(error)reject(error);
      else resolve(stdout.trim());
    });
    child.stdin?.on("error",function closed(){});
    child.stdin?.end(target.href+"\n");
  });
}

/** 每个请求和重定向重新询问当前账号的系统配置，空结果表示使用进程的系统代理环境。 */
async function systemProxy(target:URL,signal?:AbortSignal|null){
  if(process.platform==="win32"){
    const executable=join(process.env.SystemRoot??"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    return lookup(executable,["-NoLogo","-NoProfile","-NonInteractive","-Command",windowsLookup],target,signal);
  }
  if(process.platform==="darwin")return lookup("/usr/bin/osascript",["-l","JavaScript","-e",macLookup],target,signal);
  if(process.platform==="linux" && (process.env.XDG_CURRENT_DESKTOP || process.env.DBUS_SESSION_BUS_ADDRESS)){
    try{return await lookup("/usr/bin/python3",["-I","-c",linuxLookup],target,signal);}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  }
  return "";
}

/** SOCKS 建链后复用 Undici 的 TLS 验证，模型主机及证书校验沿用原请求。 */
function socksAgent(proxy:URL){
  const tls=buildConnector({});
  return new Agent({connect:function connect(options,callback){
    const username=decodeURIComponent(proxy.username),password=decodeURIComponent(proxy.password);
    void SocksClient.createConnection({
      command:"connect",
      proxy:{host:proxy.hostname.replace(/^\[|\]$/g,""),port:Number(proxy.port || "1080"),type:5,userId:username,password},
      destination:{host:options.hostname.replace(/^\[|\]$/g,""),port:Number(options.port || (options.protocol==="https:"?"443":"80"))},
      timeout:10_000,
    }).then(function connected({socket}){
      if(options.protocol==="https:")tls({...options,httpSocket:socket},callback);
      else callback(null,socket);
    },function failed(error:Error){callback(error,null);});
  }});
}

const agents=new Map<string,Dispatcher>();
/** 连接池按当前代理地址或系统环境区分，退役的池允许已开始的流正常完成。 */
function dispatcherFor(address:string){
  const {http_proxy,HTTP_PROXY,https_proxy,HTTPS_PROXY,no_proxy,NO_PROXY}=process.env;
  const httpProxy=http_proxy??HTTP_PROXY??"",httpsProxy=https_proxy??HTTPS_PROXY??"",noProxy=no_proxy??NO_PROXY??"";
  if(!address && !httpProxy && !httpsProxy)address="direct://";
  const key=address||JSON.stringify([httpProxy,httpsProxy,noProxy]);
  const current=agents.get(key);
  if(current)return current;
  let next:Dispatcher;
  if(!address)next=new EnvHttpProxyAgent({httpProxy,httpsProxy,noProxy});
  else if(address==="direct://")next=new Agent();
  else {
    const proxy=new URL(address);
    if(proxy.protocol==="socks5:" || proxy.protocol==="socks5h:" || proxy.protocol==="socks:")next=socksAgent(proxy);
    else if(proxy.protocol==="http:" || proxy.protocol==="https:")next=new ProxyAgent({uri:proxy.href,proxyTunnel:false});
    else throw new TypeError("Unsupported system proxy protocol");
  }
  agents.set(key,next);
  if(agents.size>8){
    const oldest=agents.keys().next().value!;
    const expired=agents.get(oldest)!;
    agents.delete(oldest);
    void expired.close().catch(function closed(){});
  }
  return next;
}

/** fetch 和代理连接池共用同一份 Undici，避免 Node 升级后两端使用不同的回调协议。 */
export const nodeSystemProxyFetch: typeof fetch = async function fetchModel(input,init){
  const signal=init?.signal??(input instanceof Request?input.signal:undefined);
  const dispatcher:Pick<Dispatcher,"dispatch">={dispatch(options,handler){
    async function send(){
      signal?.throwIfAborted();
      const target=new URL(options.path,options.origin);
      const address=await systemProxy(target,signal);
      signal?.throwIfAborted();
      dispatcherFor(address).dispatch(options,handler);
    }
    void send().catch(function failed(error:Error){
      handler.onError?.(signal?.aborted?error:new Error("System model proxy unavailable"));
    });
    return true;
  }};
  // 宿主的 Request 有独立的类标识，先合并调用方覆盖项，再按标准请求字段交给 Undici。
  const request = input instanceof Request ? new Request(input, init) : undefined;
  const options = Object.assign(request ?? { ...init }, { dispatcher });
  const response = await undiciFetch(request?.url ?? String(input), options as Parameters<typeof undiciFetch>[1]);
  return response as unknown as Response;
};
