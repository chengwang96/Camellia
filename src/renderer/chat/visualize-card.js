'use strict';

(() => {
  const STYLES = new Set(['whale', 'editorial', 'paper', 'sketch', 'terminal']);
  const MAX_STATE_BYTES = 64 * 1024;
  const MAX_ACTION_BYTES = 1400;
  const MAX_FILL_CHARS = 2000;
  let mountedCards = 0;
  let removalObserver = null;
  function watchCardRemoval() {
    mountedCards++;
    if (removalObserver) return;
    // Observe removals rather than retaining a registry of card DOM nodes.
    // A synchronous layout move leaves the node connected by delivery time.
    removalObserver = new MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes) {
        if (node.nodeType !== 1 || node.isConnected) continue;
        node.disposeVisualize?.();
        for (const card of node.querySelectorAll('.visualize-block')) card.disposeVisualize?.();
      }
    });
    removalObserver.observe(document.documentElement, { childList: true, subtree: true });
  }
  function contentSecurityPolicy(origins = []) {
    const network = origins.length ? ' ' + origins.join(' ') : '';
    return [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      'img-src data: blob:' + network,
      'media-src data: blob:' + network,
      'font-src data:',
      "style-src 'unsafe-inline'",
      "script-src 'unsafe-inline'",
    ].join('; ');
  }
  const THEME_CSS = [
    ':root{--viz-bg:#ffffff;--viz-fg:#1c2430;--viz-muted:#5c6678;--viz-border:#d8dee8;--viz-accent:#3f6fd8;--viz-good:#1d8a58;--viz-warn:#a66a00;--viz-font:"Segoe UI","Microsoft YaHei",sans-serif;color-scheme:light;}',
    ':root[data-theme=dark]{--viz-bg:#171b24;--viz-fg:#e7ebf5;--viz-muted:#9eabc4;--viz-border:#2c3650;--viz-accent:#6f9cff;--viz-good:#8ad9ae;--viz-warn:#ffd27a;color-scheme:dark;}',
    '.viz-theme{min-height:100%;padding:16px;border-radius:12px;background:var(--viz-bg);color:var(--viz-fg);font-family:var(--viz-font);box-sizing:border-box;}',
    '.viz-theme > *{background-color:transparent !important;}',
    '.viz-theme *{box-sizing:border-box;}',
    '.viz-theme h1,.viz-theme h2,.viz-theme h3{color:var(--viz-fg);letter-spacing:-.02em;margin:.2em 0 .5em;}',
    '.viz-theme p{color:var(--viz-muted);line-height:1.55;}',
    '.viz-theme table{width:100%;border-collapse:collapse;font-size:12px;}',
    '.viz-theme th{color:var(--viz-muted);text-align:left;border-bottom:1px solid var(--viz-border);padding:8px;}',
    '.viz-theme td{border-bottom:1px solid color-mix(in srgb,var(--viz-border) 65%,transparent);padding:8px;}',
    '.viz-theme button,.viz-theme input,.viz-theme select,.viz-theme textarea{font:inherit;}',
    '.viz-theme button,.viz-theme select{min-height:36px;max-width:100%;border:1px solid var(--viz-border);border-radius:9px;background-color:color-mix(in srgb,var(--viz-fg) 3%,var(--viz-bg));color:var(--viz-fg);line-height:1.4;transition:background-color .14s ease,border-color .14s ease,color .14s ease;}',
    '.viz-theme button{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 12px;appearance:none;vertical-align:middle;}',
    '.viz-theme button:not(:disabled):hover,.viz-theme select:not(:disabled):hover{background-color:color-mix(in srgb,var(--viz-fg) 6%,var(--viz-bg));border-color:color-mix(in srgb,var(--viz-fg) 25%,var(--viz-border));}',
    '.viz-theme button:not(:disabled):active{background-color:color-mix(in srgb,var(--viz-fg) 10%,var(--viz-bg));}',
    '.viz-theme button.btn-primary,.viz-theme button[aria-pressed="true"]{background-color:var(--viz-accent);border-color:var(--viz-accent);color:var(--viz-bg);}',
    '.viz-theme button.btn-primary:not(:disabled):hover,.viz-theme button[aria-pressed="true"]:not(:disabled):hover{background-color:color-mix(in srgb,var(--viz-accent) 88%,var(--viz-fg));border-color:var(--viz-accent);}',
    '.viz-theme button.btn-ghost{background-color:transparent;border-color:transparent;}',
    '.viz-theme button.btn-ghost:not(:disabled):hover{background-color:color-mix(in srgb,var(--viz-fg) 6%,var(--viz-bg));border-color:transparent;}',
    '.viz-theme select{min-width:0;padding:7px 12px;vertical-align:middle;}',
    '.viz-theme label:has(> select){display:inline-flex;align-items:center;gap:8px;min-width:0;max-width:100%;}',
    '.viz-theme label > select{flex:1 1 0%;}',
    '.viz-theme select:not([multiple]):not([size]),.viz-theme select:not([multiple])[size="1"]{appearance:none;padding-right:34px;background-image:linear-gradient(45deg,transparent 42%,var(--viz-muted) 43%,var(--viz-muted) 57%,transparent 58%),linear-gradient(135deg,transparent 42%,var(--viz-muted) 43%,var(--viz-muted) 57%,transparent 58%);background-position:calc(100% - 18px) center,calc(100% - 12px) center;background-size:6px 6px;background-repeat:no-repeat;}',
    '.viz-theme select option,.viz-theme select optgroup{background:var(--viz-bg);color:var(--viz-fg);}',
    '.viz-theme button:focus-visible,.viz-theme select:focus-visible{outline:2px solid var(--viz-accent);outline-offset:2px;}',
    '.viz-theme button:disabled,.viz-theme select:disabled{opacity:.48;cursor:not-allowed;}',
    '@media(pointer:coarse){.viz-theme button,.viz-theme select{min-height:44px;}}',
    '@media(prefers-reduced-motion:reduce){.viz-theme button,.viz-theme select{transition:none;}}',
    '.viz-theme img{max-width:100%;height:auto;border-radius:8px;}',
    '.viz-theme code,.viz-theme pre{font-family:Consolas,"SFMono-Regular",monospace;}',
    '.viz-theme .viz-error{color:#ff9d9d;}',
    '.viz-paper,.viz-editorial,.viz-sketch{color-scheme:light;}',
    '.viz-terminal{color-scheme:dark;}',
    '.viz-paper{--viz-bg:#ffffff !important;--viz-fg:#1c2430 !important;--viz-muted:#5c6678 !important;--viz-border:#d8dee8 !important;--viz-accent:#3f6fd8 !important;--viz-good:#1d8a58 !important;--viz-warn:#a66a00 !important;--viz-font:Georgia,"Times New Roman",serif !important;}',
    '.viz-editorial{--viz-bg:#fbf7ef !important;--viz-fg:#221f1a !important;--viz-muted:#766b5d !important;--viz-border:#ded3c2 !important;--viz-accent:#b4532a !important;--viz-good:#2d7a54 !important;--viz-warn:#9a6500 !important;--viz-font:Georgia,"Times New Roman",serif !important;}',
    '.viz-sketch{--viz-bg:#fffdf4 !important;--viz-fg:#24221d !important;--viz-muted:#6e6659 !important;--viz-border:#cfc4a9 !important;--viz-accent:#2f6f8f !important;--viz-good:#387b4a !important;--viz-warn:#a66a00 !important;--viz-font:"Segoe Print","Comic Sans MS",cursive !important;border:2px solid var(--viz-border);box-shadow:3px 4px 0 rgba(36,34,29,.12);}',
    '.viz-terminal{--viz-bg:#07110c !important;--viz-fg:#b7f7c8 !important;--viz-muted:#75a888 !important;--viz-border:#245238 !important;--viz-accent:#50e38d !important;--viz-good:#50e38d !important;--viz-warn:#f2c14e !important;--viz-font:Consolas,"SFMono-Regular",monospace !important;border-radius:4px;}',
  ].join('');

  function parseValue(value, depth = 0) {
    if (depth > 6 || value == null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed.startsWith('{')) return null;
      try { return parseValue(JSON.parse(trimmed), depth + 1); }
      catch { return null; }
    }
    if (typeof value !== 'object') return null;
    if (value.ok !== false && value.visualize) {
      const card = value.visualize;
      return card && typeof card.cardId === 'string' && card.cardId && typeof card.title === 'string'
        ? card : null;
    }
    if (typeof value.output === 'string') {
      const card = parseValue(value.output, depth + 1);
      if (card) return card;
    }
    if (Array.isArray(value.content)) {
      for (const item of value.content) {
        const card = parseValue(item?.text ?? item?.structuredContent ?? item, depth + 1);
        if (card) return card;
      }
    }
    if (value.structuredContent) return parseValue(value.structuredContent, depth + 1);
    return null;
  }

  function parse(text) {
    return parseValue(text);
  }

  function resolvedTheme() {
    const value = document.documentElement.dataset.theme;
    if (value === 'light' || value === 'dark') return value;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function byteLength(value) {
    const text = String(value ?? '');
    try { return new TextEncoder().encode(text).length; }
    catch { return text.length * 2; }
  }

  function normalizeState(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    let encoded;
    try { encoded = JSON.stringify(value); }
    catch { return null; }
    if (typeof encoded !== 'string' || byteLength(encoded) > MAX_STATE_BYTES) return null;
    try { return JSON.parse(encoded); }
    catch { return null; }
  }

  function normalizeAction(value) {
    if (!value || typeof value !== 'object') return null;
    const type = String(value.type || '').trim().slice(0, 80);
    const label = String(value.label || type).trim().slice(0, 200);
    const payload = value.payload === undefined ? null : value.payload;
    let encoded;
    try { encoded = JSON.stringify(payload); }
    catch { return null; }
    if (!type || !label || typeof encoded !== 'string' || byteLength(encoded) > MAX_ACTION_BYTES)
      return null;
    try { return { type, label, payload: JSON.parse(encoded) }; }
    catch { return null; }
  }

  function scriptJson(value) {
    return JSON.stringify(value ?? null)
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function tr(value) {
    return window.CamelliaI18n?.t?.(value) || value;
  }

  function bridgeDocumentScript(card, state) {
    const legacy = card.layoutVersion !== 2;
    return '<script>(function(){' +
      'var cardId=' + scriptJson(String(card.cardId)) + ';' +
      'var stateValue=' + scriptJson(normalizeState(state) || {}) + ';' +
      'var networkOrigins=' + scriptJson(Array.isArray(card.networkOrigins) ? card.networkOrigins : []) + ';' +
      'var networkAllowed=' + (card.networkApproved === true ? 'true' : 'false') + ';' +
      'var networkRequests={},networkSequence=0,localImageRequests={};' +
      'var activated=false,dataCache=null,presenting=false,dismissPresentationClick=false;' +
      'var MAX_STATE_BYTES=' + MAX_STATE_BYTES + ',MAX_ACTION_BYTES=' + MAX_ACTION_BYTES + ';' +
      'function byteLength(text){try{return new TextEncoder().encode(String(text)).length;}catch(_){return String(text).length*2;}}' +
      'function clone(value){try{return JSON.parse(JSON.stringify(value));}catch(_){return null;}}' +
      'function normalizeState(value){if(!value||typeof value!=="object"||Array.isArray(value))return null;var encoded;try{encoded=JSON.stringify(value);}catch(_){return null;}if(typeof encoded!=="string"||byteLength(encoded)>MAX_STATE_BYTES)return null;return JSON.parse(encoded);}' +
      'function post(message){try{parent.postMessage(Object.assign({cardId:cardId},message),"*");}catch(_){}}' +
      'var legacy=' + legacy + ',expanded=false;' +
      // Saved fragments can depend on the viewport even while embedded.
      'function legacyFixedLayout(){return !!document.querySelector(".stage-mode,.viz-stage,[data-viz-self-stage]")||getComputedStyle(document.documentElement).getPropertyValue("--stage-scale")!=="";}' +
      'function size(){if(presenting||expanded)return;var root=document.querySelector(".viz-theme");if(!root)return;' +
      'var body=document.body;var h=legacy?Math.max(body.scrollHeight,Math.ceil(body.getBoundingClientRect().height)):root.offsetHeight;' +
      'post({type:"camellia-visualize-height",height:h});' +
      'var style=getComputedStyle(root);var outer=(parseFloat(style.paddingLeft)||0)+(parseFloat(style.paddingRight)||0)+(parseFloat(style.borderLeftWidth)||0)+(parseFloat(style.borderRightWidth)||0);' +
      'var content=0;for(var el of root.children){if(/^(SCRIPT|STYLE|LINK|META)$/.test(el.tagName))continue;' +
      'if(!legacy&&/^(absolute|fixed)$/.test(getComputedStyle(el).position))continue;' +
      'content=Math.max(content,el.offsetWidth||el.clientWidth||0,legacy?el.scrollWidth||0:0);}' +
      'if(content>0||!legacy){var width=Math.ceil(content+outer);post({type:"camellia-visualize-width",width:!content?0:Math.min(1600,Math.max(240,width))});}}' +
      'function setPresenting(active){presenting=active===true;' +
      'if(presenting){if(legacy&&legacyFixedLayout())document.documentElement.setAttribute("data-viz-self-stage","1");document.documentElement.setAttribute("data-viz-presenting","1");}' +
      'else{dismissPresentationClick=false;document.documentElement.removeAttribute("data-viz-presenting");document.querySelectorAll("video,audio").forEach(function(media){try{media.pause();}catch(_){}});}' +
      'window.dispatchEvent(new CustomEvent("camellia:presentation",{detail:{active:presenting}}));setTimeout(size,0);' +
      // The card may only switch to its stage layout after handling the event.
      'if(legacy&&presenting)setTimeout(function(){if(legacyFixedLayout())document.documentElement.setAttribute("data-viz-self-stage","1");},160);}' +
      'function setExpanded(active){expanded=active===true;if(expanded)document.documentElement.setAttribute("data-viz-expanded","1");else document.documentElement.removeAttribute("data-viz-expanded");window.dispatchEvent(new CustomEvent("camellia:expand",{detail:{active:active===true}}));setTimeout(size,0);}' +
      'function scanData(){if(dataCache)return dataCache;dataCache={};var scripts=document.querySelectorAll("script[data-viz-name]");' +
      'for(var index=0;index<scripts.length;index++){if(scripts[index].type!=="application/json")continue;var name=scripts[index].getAttribute("data-viz-name");if(!name)continue;try{dataCache[name]=JSON.parse(scripts[index].textContent||"null");}catch(_){dataCache[name]=null;}}return dataCache;}' +
      'function networkFetch(url,options){return new Promise(function(resolve,reject){' +
      'if(!networkAllowed)return reject(new Error("Network access has not been approved for this card"));' +
      'var target;try{target=new URL(String(url));}catch(_){return reject(new Error("Invalid network URL"));}' +
      'if(target.protocol!=="https:"||networkOrigins.indexOf(target.origin)<0)return reject(new Error("Network origin is not allowed"));' +
      'var method=String(options&&options.method||"GET").toUpperCase();if(method!=="GET"&&method!=="HEAD")return reject(new Error("Only GET and HEAD network requests are allowed"));' +
      'var requestId=cardId+":"+(++networkSequence)+":"+Date.now();networkRequests[requestId]={resolve:resolve,reject:reject};' +
      'post({type:"camellia-visualize-network-request",requestId:requestId,url:target.href,method:method});' +
      'setTimeout(function(){if(networkRequests[requestId]){delete networkRequests[requestId];reject(new Error("Network request timed out"));}},12000);});}' +
      // A card may construct a relative image URL in JavaScript. Resolve it
      // through the host's workspace lookup instead of letting Chromium turn
      // it into a file:// request against the renderer directory.
      'function localImage(url){if(!/^[^\\0-\\x1f\\x7f]{1,4096}$/.test(String(url)))return Promise.reject(new Error("Invalid workspace image path"));return new Promise(function(resolve,reject){' +
      'var requestId=cardId+":"+(++networkSequence)+":"+Date.now();localImageRequests[requestId]={resolve:resolve,reject:reject};' +
      'post({type:"camellia-visualize-local-image",requestId:requestId,path:String(url)});' +
      'setTimeout(function(){if(localImageRequests[requestId]){delete localImageRequests[requestId];reject(new Error("Workspace image timed out"));}},15000);});}' +
      'function remoteImageAllowed(url){var target;try{target=new URL(String(url));}catch(_){return false;}' +
      'if(target.protocol==="http:"||target.protocol==="https:")return networkAllowed&&networkOrigins.indexOf(target.origin)>=0;' +
      'return target.protocol==="blob:";}' +
      'var nativeImageSource=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");' +
      'function relativeImageSource(image){var source=String(image.getAttribute("src")||"");' +
      'if(!source||/^(?:[a-z]+:|\\/\\/|data:|blob:|#)/i.test(source))return "";return source;}' +
      'function resolveRelativeImages(root){if(!root||!root.querySelectorAll)return;' +
      'var images=root.matches&&root.matches("img[src]")?[root]:Array.from(root.querySelectorAll("img[src]"));' +
      'for(var index=0;index<images.length;index++){var image=images[index];if(image.__camelliaLocalImage)continue;' +
      'var source=relativeImageSource(image);if(!source)continue;image.__camelliaLocalImage=true;' +
      'image.removeAttribute("src");localImage(source).then(function(result){nativeImageSource.set.call(image,result.dataUrl);},function(){image.dispatchEvent(new Event("error"));});}}' +
      'if(nativeImageSource&&nativeImageSource.set&&nativeImageSource.get){Object.defineProperty(HTMLImageElement.prototype,"src",{configurable:true,enumerable:nativeImageSource.enumerable,' +
      'get:function(){return nativeImageSource.get.call(this);},' +
      'set:function(value){var source=String(value||"");' +
      'if(/^(?:https?:|blob:)/i.test(source)){if(!remoteImageAllowed(source))return;nativeImageSource.set.call(this,source);return;}' +
      'if(!/^(?:[a-z]+:|\\/\\/|data:|blob:|#)/i.test(source)){' +
      'var image=this;if(image.__camelliaLocalImage)return;image.__camelliaLocalImage=true;' +
      'localImage(source).then(function(result){nativeImageSource.set.call(image,result.dataUrl);},function(error){image.dispatchEvent(new Event("error"));});return;}' +
      'nativeImageSource.set.call(this,value);}});}' +
      // innerHTML does not invoke the src setter. Mark parsed relative images
      // and resolve them once they are inserted; also sweep after ready for
      // images created by card scripts before their first layout.
      'if(window.MutationObserver){new MutationObserver(function(records){for(var index=0;index<records.length;index++){' +
      'for(var added of records[index].addedNodes){if(added.nodeType===1)resolveRelativeImages(added);}}})' +
      '.observe(document.documentElement,{childList:true,subtree:true});}' +
      'document.addEventListener("error",function(event){if(event.target&&event.target.tagName==="IMG"&&relativeImageSource(event.target)){event.target.__camelliaLocalImage=false;resolveRelativeImages(event.target);}},true);' +
      'function activate(){activated=true;}' +
      'document.addEventListener("pointerdown",activate,true);document.addEventListener("keydown",activate,true);' +
      'document.addEventListener("contextmenu",function(event){if(!presenting)return;dismissPresentationClick=true;event.preventDefault();post({type:"camellia-visualize-present-menu",x:event.clientX,y:event.clientY});},true);' +
      'var slideInteractive="button,a,area,input,select,textarea,label,summary,video,audio,iframe,object,embed,[contenteditable]:not([contenteditable=false]),[tabindex]:not([tabindex=\\\"-1\\\"]),[role=button],[role=link],[role=slider],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=combobox],[role=textbox],[data-viz-interactive]";' +
      'document.addEventListener("click",function(event){if(!presenting||document.documentElement.getAttribute("data-viz-presentation")!=="slides"||!window.camelliaVisualize.presentation.clickToAdvance)return;' +
      'if(dismissPresentationClick){dismissPresentationClick=false;return;}if(event.defaultPrevented||event.button!==0||event.detail>1||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey||event.target.closest(slideInteractive))return;' +
      'var selection=window.getSelection();if(selection&&!selection.isCollapsed)return;window.dispatchEvent(new CustomEvent("camellia:presentation-command",{detail:{command:"next"}}));});' +
      'document.addEventListener("pointerdown",function(){if(presenting)post({type:"camellia-visualize-dismiss-menu"});},true);' +
      'document.addEventListener("keydown",function(event){if(presenting&&event.key==="Escape")post({type:"camellia-visualize-exit-present"});},true);' +
      'window.addEventListener("message",function(event){if(event.source!==parent||!event.data||event.data.cardId!==cardId)return;' +
      'if(event.data.type==="camellia-visualize-present"){setPresenting(event.data.active===true);return;}' +
      'if(event.data.type==="camellia-visualize-expand"){setExpanded(event.data.active===true);return;}' +
      'if(event.data.type==="camellia-visualize-refit"){size();return;}' +
      'if(event.data.type==="camellia-visualize-present-command"){dismissPresentationClick=false;if(presenting&&["previous","next"].indexOf(event.data.command)>=0)window.dispatchEvent(new CustomEvent("camellia:presentation-command",{detail:{command:event.data.command}}));return;}' +
      'if(event.data.type==="camellia-visualize-network-response"){var pending=networkRequests[event.data.requestId];if(!pending)return;delete networkRequests[event.data.requestId];' +
      'if(event.data.ok===true)pending.resolve(String(event.data.text||""));else pending.reject(new Error(String(event.data.error||"Network request failed")));return;}' +
      'if(event.data.type==="camellia-visualize-local-image-response"){var local=localImageRequests[event.data.requestId];if(!local)return;delete localImageRequests[event.data.requestId];' +
      'if(event.data.ok===true)local.resolve({dataUrl:String(event.data.dataUrl||"")});else local.reject(new Error(String(event.data.error||"Workspace image unavailable")));}});' +
      'window.camelliaVisualize={version:2,' +
      'presentation:{clickToAdvance:true},' +
      'state:{get:function(){return clone(stateValue);},' +
      'set:function(value){var next=normalizeState(value);if(!next)return false;stateValue=next;post({type:"camellia-visualize-state",state:next});return true;},' +
      'patch:function(value){if(!value||typeof value!=="object"||Array.isArray(value))return false;return window.camelliaVisualize.state.set(Object.assign({},stateValue,value));},' +
      'reset:function(){stateValue={};post({type:"camellia-visualize-state",state:{}});return true;}},' +
      'data:{get:function(name){var data=scanData();return Object.prototype.hasOwnProperty.call(data,name)?clone(data[name]):null;},' +
      'list:function(){return Object.keys(scanData());},has:function(name){return Object.prototype.hasOwnProperty.call(scanData(),name);}},' +
      'network:{allowed:networkAllowed,origins:networkOrigins.slice(),fetch:networkFetch,json:function(url,options){return networkFetch(url,options).then(function(text){return JSON.parse(text);});}},' +
      'fill:function(text){if(activated&&typeof text==="string"&&text.trim()&&text.length<=' + MAX_FILL_CHARS + ')post({type:"camellia-visualize-fill",text:text});},' +
      'action:function(input){if(!activated||!input||typeof input!=="object")return false;' +
      'var type=String(input.type||"").trim().slice(0,80);var label=String(input.label||type).trim().slice(0,200);' +
      'var payload=input.payload===undefined?null:input.payload;var encoded=JSON.stringify(payload);' +
      'if(!type||!label||typeof encoded!=="string"||byteLength(encoded)>MAX_ACTION_BYTES)return false;' +
      'post({type:"camellia-visualize-action",action:{type:type,label:label,payload:JSON.parse(encoded)}});return true;}};' +
      'window.__camelliaVisualizeBridge={ready:function(){dataCache=null;scanData();resolveRelativeImages(document);var slides=!!document.querySelector("[data-viz-presentation=slides]");if(slides)document.documentElement.setAttribute("data-viz-presentation","slides");' +
      'post({type:"camellia-visualize-ready",slides:slides,legacyRatio:legacy&&(slides||legacyFixedLayout())});size();' +
      'if(window.ResizeObserver){var root=document.querySelector(".viz-theme");var observer=new ResizeObserver(size);' +
      'if(legacy){observer.observe(document.documentElement);}else{var observeChildren=function(){observer.disconnect();observer.observe(root);for(var child of root.children)observer.observe(child);};observeChildren();new MutationObserver(observeChildren).observe(root,{childList:true});}}' +
      'window.addEventListener("load",size);window.addEventListener("resize",size);}};' +
      '})();</script>';
  }

  function frameDocument(card, fragment, theme = resolvedTheme(), state = {}) {
    const style = STYLES.has(card.style) ? card.style : 'whale';
    const csp = contentSecurityPolicy(card.networkApproved === true && Array.isArray(card.networkOrigins)
      ? card.networkOrigins : []);
    const layoutCss = card.layoutVersion === 2
      ? '.viz-theme{display:flow-root;min-height:0;padding:var(--viz-padding,16px)}' +
        'html[data-viz-presenting="1"] .viz-theme{min-height:100vh}'
      // Compatibility for saved fragments that relied on fullscreen styling.
      : 'html[data-viz-presenting="1"] .viz-theme{min-height:100vh;padding:clamp(20px,3vw,48px);display:flex;flex-direction:column;align-items:center;}' +
        'html[data-viz-presenting="1"]:not([data-viz-presentation="slides"]):not([data-viz-self-stage="1"]) .viz-theme > *:not(script):not(style):not(link):not(meta){width:100% !important;max-width:none !important;margin:auto;}' +
        'html[data-viz-presenting="1"][data-viz-presentation="slides"]{background:#000;}' +
        'html[data-viz-presenting="1"][data-viz-presentation="slides"] body{height:100vh;overflow:hidden;background:#000;}' +
        'html[data-viz-presenting="1"][data-viz-presentation="slides"] .viz-theme{height:100vh;min-height:0;padding:0;border:0;border-radius:0;background:#000;}';
    return '<!doctype html><html data-theme="' + (theme === 'dark' ? 'dark' : 'light') + '"><head><meta charset="utf-8">' +
      '<title>' + escapeHtml(card.title || 'Camellia visualization') + '</title>' +
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
      '<meta name="color-scheme" content="light dark">' +
      '<style>html,body{margin:0;background:var(--viz-bg);color:var(--viz-fg);' +
      'font:14px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;scrollbar-width:none;-ms-overflow-style:none;}' +
      '*{box-sizing:border-box}body{overflow:auto;padding:0;}button,input,select,textarea{font:inherit;}' +
      'body::-webkit-scrollbar{width:0;height:0;display:none}' + THEME_CSS + layoutCss + '</style>' +
      bridgeDocumentScript(card, state) +
      '</head><body><div class="viz-theme viz-' + style + '">' + fragment +
      '</div><script>window.__camelliaVisualizeBridge&&window.__camelliaVisualizeBridge.ready();</script></body></html>';
  }

  async function respondToLocalImageRequest(frame, sessionId, cardId, data) {
    const requestId = String(data.requestId || '').slice(0, 160);
    if (!requestId || !window.dshDesktop.visualizeLocalImage) return;
    let result;
    try {
      result = await window.dshDesktop.visualizeLocalImage({
        sessionId, cardId, path: String(data.path || ''),
      });
    } catch (error) {
      result = { ok: false, error: error.message || 'Workspace image unavailable' };
    }
    frame?.contentWindow?.postMessage({
      cardId,
      type: 'camellia-visualize-local-image-response',
      requestId,
      ...result,
    }, '*');
  }

  function versionLabel(card) {
    return Number.isSafeInteger(card.revision) && card.revision > 0 ? 'v' + card.revision : '';
  }

  async function previewRevision(card, sessionId, engine = 'claude') {
    const previewTitle = value => [value.title || tr('Untitled card'), versionLabel(value)].filter(Boolean).join(' · ');
    const title = previewTitle(card);
    const dialog = document.createElement('dialog');
    dialog.className = 'visualize-revision-dialog';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML =
      '<header class="file-viewer-header"><div class="file-viewer-title-wrap"><h2 class="file-viewer-title"></h2></div>' +
      '<form method="dialog" class="file-viewer-actions"><button type="submit" autofocus>' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>' +
      '</button></form></header><div class="visualize-revision-content"><div class="visualize-loading" role="status"></div></div>';
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('button').setAttribute('aria-label', tr('Close'));
    const content = dialog.querySelector('.visualize-revision-content');
    const status = content.firstElementChild;
    status.textContent = tr('Loading visualization…');
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    try {
      const payload = { sessionId, cardId: card.cardId, revision: card.revision };
      const result = window.dshDesktop.visualizeGet
        ? await window.dshDesktop.visualizeGet(payload)
        : await window.dshDesktop.conversationCommand({ engine, action: 'visualize-get', payload });
      if (!dialog.open) return;
      const snapshot = result?.card;
      if (!result?.ok || typeof snapshot?.html !== 'string'
          || (card.revision !== undefined && snapshot.revision !== card.revision))
        throw new Error('Card version is unavailable');
      const resolvedTitle = previewTitle(snapshot);
      dialog.setAttribute('aria-label', resolvedTitle);
      dialog.querySelector('h2').textContent = resolvedTitle;
      const frame = document.createElement('iframe');
      frame.className = 'visualize-frame';
      frame.title = resolvedTitle;
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      frame.srcdoc = frameDocument({ ...snapshot, networkApproved: false }, snapshot.html,
        resolvedTheme(), snapshot.historical ? {} : snapshot.state);
      content.replaceChildren(frame);
      const onPreviewMessage = event => {
        if (!frame.contentWindow || event.source !== frame.contentWindow || !event.data
          || event.data.cardId !== card.cardId) return;
        if (event.data.type === 'camellia-visualize-local-image')
          void respondToLocalImageRequest(frame, sessionId, card.cardId, event.data);
      };
      window.addEventListener('message', onPreviewMessage);
      dialog.addEventListener('close', () => window.removeEventListener('message', onPreviewMessage), { once: true });
    } catch {
      if (!dialog.open) return;
      status.className = 'visualize-error';
      status.textContent = tr('Card version is unavailable');
    }
  }

  function mount(card, { sessionId, engine = 'claude', onFill = () => {}, onAction = () => {},
    onStatus = () => {}, onDelete = () => {}, pinned = false } = {}) {
    let currentCard = { ...card };
    let currentState = normalizeState(card.state) || {};
    let stateLoaded = card.state !== undefined;
    let pinnedRevision = pinned && versionLabel(card) ? card.revision : null;
    let loadRequest = 0;
    let historicalSnapshot = false;
    const block = document.createElement('section');
    block.className = 'visualize-block';
    block.dataset.visualizeCardId = String(card.cardId);
    block.innerHTML =
      '<div class="visualize-head">' +
      '  <div class="visualize-heading"><span class="visualize-mark" aria-hidden="true">◇</span>' +
      '    <div><div class="visualize-title-row"><div class="visualize-title"></div>' +
      '    <span class="visualize-version"></span></div><div class="visualize-summary"></div></div></div>' +
      '  <div class="visualize-actions">' +
      '    <button type="button" class="visualize-network" hidden></button>' +
      '    <button type="button" class="visualize-present" aria-label="Present visualization" title="Present visualization" aria-pressed="false">Present</button>' +
      '    <button type="button" class="visualize-expand" aria-label="Expand visualization" title="Expand visualization">Expand</button>' +
      '    <details class="visualize-more"><summary aria-label="More card actions" title="More card actions">•••</summary>' +
      '      <div class="visualize-menu dsh-pop action-menu" role="menu">' +
      '        <button type="button" class="pop-row" data-card-action="copy" role="menuitem">Copy snapshot</button>' +
      '        <button type="button" class="pop-row" data-card-action="export" role="menuitem">Export HTML</button>' +
      '        <button type="button" class="pop-row" data-card-action="reload" role="menuitem">Reload latest</button>' +
      '        <button type="button" class="pop-row" data-card-action="reset" role="menuitem">Reset state</button>' +
      '        <button type="button" class="pop-row danger visualize-delete" data-card-action="delete" role="menuitem">Delete card</button>' +
      '      </div></details>' +
      '  </div>' +
      '</div>' +
      '<div class="visualize-stale" hidden role="status">' +
      '  <span class="visualize-stale-text"></span>' +
      '  <button type="button" class="visualize-revert"></button>' +
      '</div>' +
      '<div class="visualize-frame-wrap"><div class="visualize-loading" data-i18n>Loading visualization…</div></div>';
    applyHeader(currentCard);

    const frameWrap = block.querySelector('.visualize-frame-wrap');
    const applyWidth = () => {
      if ((expanded && currentCard.layoutVersion !== 2) || document.fullscreenElement === block) {
        block.style.width = '';
        return;
      }
      const available = Math.max(240, block.parentElement?.clientWidth || window.innerWidth);
      const border = Math.max(0, block.offsetWidth - block.clientWidth);
      const requested = fitWidth ? Math.min(available, fitWidth + border) : available;
      block.classList.toggle('is-compact', requested < available - 24);
      if (requested < available - 1) block.style.width = requested + 'px';
      else block.style.width = '';
    };
    const askFrameToResize = () => {
      if (!frame || !frame.contentWindow) return;
      try { frame.contentWindow.postMessage({ type: 'camellia-visualize-refit', cardId: currentCard.cardId }, '*'); } catch (_) {}
    };
    const expand = block.querySelector('.visualize-expand');
    const present = block.querySelector('.visualize-present');
    const networkButton = block.querySelector('.visualize-network');
    const more = block.querySelector('.visualize-more');
    const menuSummary = more.querySelector('summary');
    const menuButtons = {
      copy: block.querySelector('[data-card-action="copy"]'),
      export: block.querySelector('[data-card-action="export"]'),
      reload: block.querySelector('[data-card-action="reload"]'),
      reset: block.querySelector('[data-card-action="reset"]'),
      delete: block.querySelector('[data-card-action="delete"]'),
    };
    const staleBanner = block.querySelector('.visualize-stale');
    const staleText = staleBanner.querySelector('.visualize-stale-text');
    const staleRevert = staleBanner.querySelector('.visualize-revert');
    const presentMenu = document.createElement('div');
    presentMenu.className = 'visualize-present-menu dsh-pop action-menu';
    presentMenu.setAttribute('role', 'menu');
    presentMenu.hidden = true;
    presentMenu.innerHTML = '<button type="button" class="pop-row" role="menuitem" data-present-command="previous"></button>' +
      '<button type="button" class="pop-row" role="menuitem" data-present-command="next"></button>' +
      '<hr><button type="button" class="pop-row" role="menuitem" data-present-command="exit"></button>';
    block.appendChild(presentMenu);
    const presentMenuButtons = Object.fromEntries([...presentMenu.querySelectorAll('button')]
      .map(button => [button.dataset.presentCommand, button]));
    let slideDeck = false;
    let legacyRatio = false;
    let expanded = false;
    const refreshNetworkButton = () => {
      const origins = Array.isArray(currentCard.networkOrigins) ? currentCard.networkOrigins : [];
      networkButton.hidden = historicalSnapshot || !origins.length;
      if (networkButton.hidden) return;
      const approved = currentCard.networkApproved === true;
      networkButton.textContent = tr(approved ? 'Network allowed' : 'Allow network');
      const label = tr(approved ? 'Revoke network access' : 'Allow network access');
      networkButton.setAttribute('aria-label', label);
      networkButton.setAttribute('aria-pressed', String(approved));
      networkButton.title = label + '\n' + origins.join('\n');
      networkButton.classList.toggle('is-on', approved);
    };
    const refreshCardLabels = () => {
      const active = document.fullscreenElement === block;
      present.textContent = tr(active ? 'Exit' : 'Present');
      const presentLabel = tr(active ? 'Exit presentation' : 'Present visualization');
      present.setAttribute('aria-label', presentLabel);
      present.title = presentLabel;
      expand.textContent = tr(expanded ? 'Collapse' : 'Expand');
      const expandLabel = tr(expanded ? 'Collapse visualization' : 'Expand visualization');
      expand.setAttribute('aria-label', expandLabel);
      expand.setAttribute('aria-expanded', String(expanded));
      expand.title = expandLabel;
      menuSummary.setAttribute('aria-label', tr('More card actions'));
      menuSummary.title = tr('More card actions');
      menuButtons.copy.textContent = tr('Copy snapshot');
      menuButtons.export.textContent = tr('Export HTML');
      menuButtons.reload.textContent = tr(pinnedRevision === null ? 'Reload latest' : 'View latest version');
      menuButtons.reset.textContent = tr('Reset state');
      menuButtons.delete.textContent = tr('Delete card');
      staleRevert.textContent = tr('Restore recorded version');
      refreshNetworkButton();
      presentMenu.setAttribute('aria-label', tr('Presentation menu'));
      presentMenuButtons.previous.textContent = tr('Previous slide');
      presentMenuButtons.next.textContent = tr('Next slide');
      presentMenuButtons.exit.textContent = tr(slideDeck ? 'End slide show' : 'Exit presentation') + '  ·  Esc';
    };
    let contentHeight = 420;
    let frame = null;
    // A named handler can be removed on dispose. An inline arrow registered on
    // the iframe captured this whole card and kept it alive after removal.
    const onFrameLoad = () => { postPresentState(); postExpandState(); };
    // The last width the card content asked for. The host may be narrower at
    // first (history paint, narrow panel) and wider later, so the request must
    // be re-applied whenever the column changes instead of being frozen once.
    let fitWidth = 0;
    let currentHtml = '';
    let renderedDocument = '';
    let documentGeneration = 0;
    let currentTheme = resolvedTheme();
    let disposed = false;
    let stateSaveTimer = null;
    let pendingState = null;
    let stateSaveChain = Promise.resolve();
    let stateResetting = false;
    const frameInnerWidth = () => Math.max(240,
      frame?.clientWidth || block.clientWidth || block.parentElement?.clientWidth || window.innerWidth);
    // Compatibility for cards saved before the layout box contract.
    const legacyFrameHeight = () => {
      const available = frameInnerWidth();
      return available >= 700 ? Math.round(available * 9 / 16) : Math.max(320, contentHeight);
    };
    const expandedHeight = () => Math.max(window.innerWidth < 700 ? 560 : 760, contentHeight);
    const inlineHeight = () => (legacyRatio ? legacyFrameHeight() : contentHeight);
    const applyFrameHeight = () => {
      if (!frame) return;
      frame.style.height = document.fullscreenElement === block ? '100%'
        : (expanded ? Math.max(inlineHeight(), expandedHeight()) : inlineHeight()) + 'px';
    };
    const postPresentState = () => {
      if (!frame) return;
      frame.contentWindow?.postMessage({
        cardId: currentCard.cardId,
        type: 'camellia-visualize-present',
        active: document.fullscreenElement === block,
      }, '*');
    };
    const postExpandState = () => {
      frame?.contentWindow?.postMessage({
        cardId: currentCard.cardId,
        type: 'camellia-visualize-expand',
        active: expanded,
      }, '*');
    };
    function hidePresentMenu(restoreFocus = false) {
      if (presentMenu.hidden) return;
      presentMenu.hidden = true;
      if (restoreFocus && document.fullscreenElement === block) frame?.focus();
    }
    async function exitPresentation() {
      hidePresentMenu();
      if (document.fullscreenElement !== block) return;
      try { await document.exitFullscreen(); }
      catch (error) { onStatus(tr(error.message || 'Could not exit presentation')); }
    }
    function showPresentMenu(x, y) {
      if (document.fullscreenElement !== block) return;
      presentMenuButtons.exit.textContent = tr(slideDeck ? 'End slide show' : 'Exit presentation') + '  ·  Esc';
      presentMenuButtons.previous.hidden = !slideDeck;
      presentMenuButtons.next.hidden = !slideDeck;
      presentMenu.querySelector('hr').hidden = !slideDeck;
      presentMenu.hidden = false;
      const width = presentMenu.offsetWidth, height = presentMenu.offsetHeight;
      const left = Number.isFinite(x) ? x : 8, top = Number.isFinite(y) ? y : 8;
      presentMenu.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, left)) + 'px';
      presentMenu.style.top = Math.max(8, Math.min(window.innerHeight - height - 8, top)) + 'px';
      Object.values(presentMenuButtons).find(button => !button.hidden)?.focus();
    }
    presentMenu.addEventListener('click', event => {
      const command = event.target.closest('[data-present-command]')?.dataset.presentCommand;
      if (!command) return;
      if (command === 'exit') { void exitPresentation(); return; }
      hidePresentMenu(true);
      if (document.fullscreenElement !== block || !slideDeck) return;
      frame?.contentWindow?.postMessage({ cardId: currentCard.cardId,
        type: 'camellia-visualize-present-command', command }, '*');
    });
    presentMenu.addEventListener('keydown', event => {
      const buttons = Object.values(presentMenuButtons).filter(button => !button.hidden);
      const index = buttons.indexOf(document.activeElement);
      let next;
      if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
      else if (event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = buttons.length - 1;
      else if (event.key === 'Tab') { event.preventDefault(); hidePresentMenu(true); return; }
      else return;
      event.preventDefault(); buttons[next].focus();
    });
    block.addEventListener('contextmenu', event => {
      if (document.fullscreenElement !== block) return;
      event.preventDefault(); showPresentMenu(event.clientX, event.clientY);
    });
    const onPresentPointerDown = event => {
      if (!presentMenu.contains(event.target)) hidePresentMenu();
    };
    const onPresentKeyDown = event => {
      if (document.fullscreenElement === block && event.key === 'Escape') {
        event.preventDefault(); void exitPresentation();
      }
    };
    const dismissPresentMenu = () => hidePresentMenu();
    document.addEventListener('pointerdown', onPresentPointerDown, true);
    document.addEventListener('keydown', onPresentKeyDown, true);
    window.addEventListener('blur', dismissPresentMenu);
    window.addEventListener('resize', dismissPresentMenu);
    refreshCardLabels();
    expand.addEventListener('click', () => {
      expanded = !expanded;
      block.classList.toggle('is-expanded', expanded);
      refreshCardLabels();
      applyFrameHeight();
      postExpandState();
    });
    const syncPresent = () => {
      const active = document.fullscreenElement === block;
      const wasPresenting = present.getAttribute('aria-pressed') === 'true';
      if (active === wasPresenting) return;
      hidePresentMenu();
      refreshCardLabels();
      present.setAttribute('aria-pressed', String(active));
      // Tell the document about its new mode first: while presenting, size
      // reports are ignored, so measuring before the flag flips would record
      // the fullscreen geometry as the inline one.
      postPresentState();
      applyFrameHeight();
      if (!active && currentCard.layoutVersion !== 2) {
        // Older fragments can measure their own viewport as content.
        contentHeight = currentCard.mode === 'wide' ? 560 : 420;
        if (expanded) {
          expanded = false;
          block.classList.remove('is-expanded');
          postExpandState();
          refreshCardLabels();
        }
        applyFrameHeight();
      }
      scheduleRefit();
      if (active) frame?.focus();
      else if (wasPresenting) present.focus();
    };
    present.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement === block) await document.exitFullscreen();
        else if (block.requestFullscreen) await block.requestFullscreen();
        else {
          expanded = true;
          block.classList.add('is-expanded');
          refreshCardLabels();
          applyFrameHeight();
          postExpandState();
          onStatus(tr('Fullscreen is unavailable; the card was expanded instead.'));
        }
      } catch (error) {
        expanded = true;
        block.classList.add('is-expanded');
        refreshCardLabels();
        applyFrameHeight();
        postExpandState();
        onStatus(tr('Fullscreen is unavailable; the card was expanded instead.'));
      }
    });
    document.addEventListener('fullscreenchange', syncPresent);
    window.addEventListener('camellia:language', refreshCardLabels);
    // "Show" can mount the same live version in several replies. Revocation
    // must replace every copy's iframe policy, including direct media access.
    const syncNetworkApproval = ({ detail }) => {
      if (disposed || historicalSnapshot || detail.sessionId !== sessionId || detail.cardId !== currentCard.cardId
          || detail.revision !== currentCard.revision) return;
      currentCard.networkApproved = detail.approved;
      refreshNetworkButton();
      if (frame) renderDocument();
      else void load();
    };
    window.addEventListener('camellia:visualize-network', syncNetworkApproval);
    networkButton.addEventListener('click', async () => {
      const origins = Array.isArray(currentCard.networkOrigins) ? currentCard.networkOrigins : [];
      if (historicalSnapshot || !origins.length) return;
      const approved = currentCard.networkApproved === true;
      const revision = currentCard.revision;
      const prompt = tr(approved ? 'Revoke network access for this card?' : 'Allow network access for this card?');
      if (!window.confirm(prompt + '\n\n' + origins.join('\n'))) return;
      if (!window.dshDesktop.visualizeNetwork) {
        onStatus(tr('Card network controls are unavailable.'));
        return;
      }
      try {
        const result = await window.dshDesktop.visualizeNetwork({
          sessionId, cardId: currentCard.cardId, revision, approved: !approved,
        });
        if (!result?.ok) throw new Error(result?.error || tr('Could not update network access'));
        window.dispatchEvent(new CustomEvent('camellia:visualize-network', {
          detail: { sessionId, cardId: card.cardId, revision, approved: !approved },
        }));
        if (disposed || historicalSnapshot || revision !== currentCard.revision) return;
        onStatus(tr(approved ? 'Network access revoked.' : 'Network access allowed.'));
      } catch (error) {
        onStatus(tr(error.message || 'Could not update network access'));
      }
    });

    function applyHeader(value) {
      block.dataset.visualizeStyle = STYLES.has(value.style) ? value.style : 'whale';
      block.dataset.visualizeMode = value.mode === 'wide' ? 'wide' : 'card';
      block.dataset.visualizeRevision = Number.isSafeInteger(value.revision) ? String(value.revision) : '';
      block.querySelector('.visualize-title').textContent = value.title;
      const version = block.querySelector('.visualize-version');
      version.textContent = versionLabel(value);
      version.hidden = !version.textContent;
      block.querySelector('.visualize-summary').textContent = value.summary || '';
      block.querySelector('.visualize-summary').hidden = !value.summary;
    }

    function renderDocument() {
      if (!frame || !currentHtml) return;
      const documentHtml = frameDocument(currentCard, currentHtml, currentTheme, currentState);
      if (documentHtml === renderedDocument) return;
      renderedDocument = documentHtml;
      documentGeneration++;
      hidePresentMenu();
      slideDeck = false;
      legacyRatio = false;
      if (currentCard.layoutVersion === 2) {
        fitWidth = 0;
        applyWidth();
      }
      frame.srcdoc = documentHtml;
    }

    function stateRequest(payload) {
      const request = { sessionId, cardId: currentCard.cardId, ...payload };
      if (window.dshDesktop.visualizeState) return window.dshDesktop.visualizeState(request);
      return window.dshDesktop.conversationCommand({
        engine, action: 'visualize-state', payload: request,
      });
    }

    function flushStateSave() {
      if (stateSaveTimer) {
        clearTimeout(stateSaveTimer);
        stateSaveTimer = null;
      }
      if (!pendingState) return stateSaveChain;
      const pending = pendingState;
      pendingState = null;
      stateSaveChain = stateSaveChain.then(async () => {
        const result = await stateRequest(pending);
        if (!result?.ok) throw new Error(result?.error || tr('Could not save card state'));
      }).catch(error => {
        if (!disposed) onStatus(tr('Could not save card state: {0}').replace('{0}', error.message || error));
      });
      return stateSaveChain;
    }

    function queueStateSave(value) {
      if (stateResetting || historicalSnapshot) return;
      const next = normalizeState(value);
      if (!next) return;
      const encoded = JSON.stringify(next);
      if (pendingState && pendingState.revision === currentCard.revision
          && encoded === JSON.stringify(pendingState.state)) return;
      currentState = next;
      pendingState = { state: next, revision: currentCard.revision };
      if (stateSaveTimer) clearTimeout(stateSaveTimer);
      stateSaveTimer = setTimeout(flushStateSave, 180);
    }

    async function resetState() {
      if (historicalSnapshot) return;
      if (!window.confirm(tr('Reset the saved interaction state for this card?'))) return;
      if (stateResetting) return;
      stateResetting = true;
      if (stateSaveTimer) {
        clearTimeout(stateSaveTimer);
        stateSaveTimer = null;
      }
      pendingState = null;
      try {
        const revision = currentCard.revision;
        await stateSaveChain;
        const result = await stateRequest({ state: null, clear: true, revision });
        if (disposed || result?.stale) return;
        if (!result?.ok) throw new Error(result?.error || tr('Could not reset card state'));
        currentState = {};
        renderedDocument = '';
        renderDocument();
        onStatus(tr('Card state reset.'));
      } catch (error) {
        onStatus(tr(error.message || 'Could not reset card state'));
      } finally {
        stateResetting = false;
      }
    }

    async function deleteCard() {
      const question = tr('Delete this card? Its history message stays, but the card content cannot be reopened.');
      if (!window.confirm(question)) return;
      try {
        if (!window.dshDesktop.visualizeRemove) throw new Error(tr('Card deletion is unavailable.'));
        const result = await window.dshDesktop.visualizeRemove({
          sessionId, cardId: currentCard.cardId,
        });
        if (!result?.ok) throw new Error(result?.error || tr('Could not delete the card'));
        showDeleted(tr('Card deleted. Ask the agent to create a new one if you still need it.'));
        onDelete();
        onStatus(tr('Card deleted.'));
      } catch (error) {
        onStatus(tr(error.message || 'Could not delete the card'));
      }
    }

    async function revertCard() {
      if (historicalSnapshot || staleRevert.disabled) return;
      staleRevert.disabled = true;
      try {
        if (!window.dshDesktop.visualizeRevert) throw new Error(tr('Card restore is unavailable.'));
        const revision = currentCard.revision;
        const result = await window.dshDesktop.visualizeRevert({
          sessionId, cardId: currentCard.cardId, revision,
        });
        if (disposed || historicalSnapshot || revision !== currentCard.revision) return;
        if (!result?.ok) throw new Error(result?.error || tr('Could not restore the recorded version'));
        renderedDocument = '';
        if (await load() && staleBanner.hidden) onStatus(tr('Restored the version recorded by Camellia.'));
      } catch (error) {
        onStatus(tr(error.message || 'Could not restore the recorded version'));
      } finally {
        staleRevert.disabled = false;
      }
    }

    async function reloadLatest() {
      if (!window.dshDesktop.visualizeGet && !window.dshDesktop.conversationCommand) {
        onStatus(tr('Card reload is unavailable.'));
        return;
      }
      if (pinnedRevision !== null) {
        await previewRevision({ cardId: currentCard.cardId, title: currentCard.title }, sessionId, engine);
        return;
      }
      renderedDocument = '';
      const loaded = await load();
      if (loaded) onStatus(tr('Loaded the latest card revision.'));
    }

    function showDeleted(message) {
      if (disposed) return;
      if (document.fullscreenElement === block) void document.exitFullscreen().catch(() => {});
      try { frame?.contentWindow?.postMessage({ type: 'camellia-visualize-destroy' }, '*'); } catch (_) {}
      pendingState = null;
      block.disposeVisualize();
      block.classList.add('is-deleted');
      block.querySelector('.visualize-actions')?.remove();
      block.querySelector('.visualize-stale')?.remove();
      block.querySelector('.visualize-frame-wrap')?.remove();
      const placeholder = document.createElement('div');
      placeholder.className = 'visualize-deleted';
      placeholder.textContent = message;
      block.appendChild(placeholder);
    }

    async function exportCard() {
      if (!currentHtml) return onStatus(tr('The visualization is still loading.'));
      if (!window.dshDesktop.visualizeExport) return onStatus(tr('Card export is unavailable.'));
      try {
        const result = await window.dshDesktop.visualizeExport({
          title: currentCard.title,
          cardId: currentCard.cardId,
          html: frameDocument(currentCard, currentHtml, resolvedTheme(), currentState),
        });
        if (result?.canceled) return;
        if (!result?.ok) throw new Error(result?.error || tr('Could not export visualization'));
        onStatus(tr('Visualization exported to {0}').replace('{0}', result.filePath));
      } catch (error) {
        onStatus(tr(error.message || 'Could not export visualization'));
      }
    }

    async function copyCard() {
      if (!currentHtml) return onStatus(tr('The visualization is still loading.'));
      if (!window.dshDesktop.visualizeCopy) return onStatus(tr('Card copy is unavailable.'));
      try {
        const result = await window.dshDesktop.visualizeCopy({
          title: currentCard.title,
          cardId: currentCard.cardId,
          html: frameDocument(currentCard, currentHtml, resolvedTheme(), currentState),
        });
        if (!result?.ok) throw new Error(result?.error || tr('Could not copy visualization'));
        onStatus(tr('Visualization snapshot copied.'));
      } catch (error) {
        onStatus(tr(error.message || 'Could not copy visualization'));
      }
    }

    block.querySelectorAll('[data-card-action]').forEach(button => {
      button.addEventListener('click', () => {
        more.open = false;
        if (button.dataset.cardAction === 'copy') void copyCard();
        if (button.dataset.cardAction === 'export') void exportCard();
        if (button.dataset.cardAction === 'reload') void reloadLatest();
        if (button.dataset.cardAction === 'reset') void resetState();
        if (button.dataset.cardAction === 'delete') void deleteCard();
      });
    });
    staleRevert.addEventListener('click', () => { void revertCard(); });
    // Small inline cards clip their contents. Show the actions in the top
    // layer and choose the side of the trigger with enough room.
    const menu = more.querySelector('.visualize-menu');
    const closeFloatingMenu = event => {
      if (!menu.contains(event.target instanceof Node ? event.target : null)) more.open = false;
    };
    function hideFloatingMenu() {
      document.removeEventListener('scroll', closeFloatingMenu, true);
      window.removeEventListener('resize', closeFloatingMenu);
      if (menu.matches(':popover-open')) menu.hidePopover();
    }
    if (menu.showPopover) {
      menu.popover = 'manual';
      more.addEventListener('toggle', () => {
        if (!more.open || disposed || !more.isConnected) return hideFloatingMenu();
        menu.showPopover();
        const rect = menuSummary.getBoundingClientRect();
        const { offsetWidth: width, offsetHeight: height } = menu;
        const top = rect.bottom + height + 14 <= window.innerHeight ? rect.bottom + 6 : rect.top - height - 6;
        menu.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px';
        menu.style.left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) + 'px';
        document.addEventListener('scroll', closeFloatingMenu, true);
        window.addEventListener('resize', closeFloatingMenu);
      });
    }
    more.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      more.open = false;
      more.querySelector('summary')?.focus();
    });
    const closeMoreOnOutsideClick = event => {
      if (more.open && !more.contains(event.target)) more.open = false;
    };
    document.addEventListener('pointerdown', closeMoreOnOutsideClick, true);
    async function handleNetworkRequest(data) {
      const requestId = String(data.requestId || '').slice(0, 160);
      const generation = documentGeneration;
      const origins = Array.isArray(currentCard.networkOrigins) ? currentCard.networkOrigins : [];
      const reply = result => generation === documentGeneration && frame?.contentWindow?.postMessage({
        cardId: currentCard.cardId,
        type: 'camellia-visualize-network-response',
        requestId,
        ...result,
      }, '*');
      if (!requestId) return;
      try {
        if (historicalSnapshot || currentCard.networkApproved !== true)
          throw new Error('Network access has not been approved for this card');
        const target = new URL(String(data.url || ''));
        if (target.protocol !== 'https:' || !origins.includes(target.origin))
          throw new Error('Network origin is not allowed for this card');
        const method = data.method === 'HEAD' ? 'HEAD' : 'GET';
        if (!window.dshDesktop.visualizeNetworkFetch)
          throw new Error('Network fetching is unavailable');
        reply(await window.dshDesktop.visualizeNetworkFetch({
          sessionId, cardId: currentCard.cardId, revision: currentCard.revision, url: target.href, method,
        }));
      } catch (error) {
        reply({ ok: false, error: error.message || 'Network request failed' });
      }
    }

    const onMessage = event => {
      if (!frame || event.source !== frame.contentWindow || !event.data || event.data.cardId !== card.cardId) return;
      if (event.data.type === 'camellia-visualize-height') {
        // A card that fills its frame reports the frame's own height back
        // (body.scrollHeight === viewport), so accepting it while expanded
        // locked the card to whatever height it happened to have. That is why
        // Esc after Present left a much taller card: the expanded 760px frame
        // was recorded as the content height. Only accept reports while the
        // card is inline and collapsed.
        if (expanded || document.fullscreenElement === block) return;
        const measured = Number(event.data.height);
        if (!Number.isFinite(measured)) return;
        contentHeight = Math.max(currentCard.layoutVersion === 2 ? 1 : 140, Math.min(1400, measured));
        applyFrameHeight();
      } else if (event.data.type === 'camellia-visualize-width') {
        if (expanded || document.fullscreenElement === block) return;
        const width = Math.max(0, Math.min(1600, Number(event.data.width) || 0));
        if (fitWidth === width) return;
        fitWidth = width;
        applyWidth();
        applyFrameHeight();
      } else if (event.data.type === 'camellia-visualize-fill') {
        if (!historicalSnapshot) onFill(String(event.data.text || ''));
      } else if (event.data.type === 'camellia-visualize-state') {
        queueStateSave(event.data.state);
      } else if (event.data.type === 'camellia-visualize-action') {
        const action = normalizeAction(event.data.action);
        if (action && !historicalSnapshot) onAction({ ...action, cardId: currentCard.cardId, title: currentCard.title });
      } else if (event.data.type === 'camellia-visualize-network-request') {
        void handleNetworkRequest(event.data);
      } else if (event.data.type === 'camellia-visualize-local-image') {
        void respondToLocalImageRequest(frame, sessionId, currentCard.cardId, event.data);
      } else if (event.data.type === 'camellia-visualize-ready') {
        slideDeck = event.data.slides === true;
        legacyRatio = currentCard.layoutVersion !== 2 && event.data.legacyRatio === true;
        applyFrameHeight();
      } else if (event.data.type === 'camellia-visualize-present-menu') {
        const rect = frame.getBoundingClientRect();
        showPresentMenu(rect.left + Number(event.data.x), rect.top + Number(event.data.y));
      } else if (event.data.type === 'camellia-visualize-dismiss-menu') {
        hidePresentMenu();
      } else if (event.data.type === 'camellia-visualize-exit-present') {
        void exitPresentation();
      }
    };
    window.addEventListener('message', onMessage);

    function applyTheme() {
      const nextTheme = resolvedTheme();
      if (nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      renderDocument();
    }
    const themeObserver = new MutationObserver(applyTheme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mediaTheme = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onSystemTheme = applyTheme;
    mediaTheme?.addEventListener?.('change', onSystemTheme);

    // The chat column changes width when the window resizes, the sidebar
    // collapses or a turn is re-laid out. Re-apply the last requested width
    // instead of leaving the card at the width measured during the first paint.
    let columnWidth = block.parentElement?.clientWidth || 0;
    let columnFrame = 0;
    // Pending presentation refits are tracked so disposal can cancel them.
    // A stray timer would keep a removed card (and its iframe) reachable.
    let refitTimer = 0, refitFrame = 0;
    const runRefit = () => {
      if (disposed) return;
      applyWidth();
      applyFrameHeight();
      askFrameToResize();
    };
    const scheduleRefit = () => {
      cancelAnimationFrame(refitFrame);
      clearTimeout(refitTimer);
      refitFrame = requestAnimationFrame(() => { refitFrame = 0; runRefit(); });
      if (currentCard.layoutVersion !== 2) {
        refitTimer = setTimeout(() => { refitTimer = 0; runRefit(); }, 120);
      }
    };
    let columnTarget = null;
    const columnObserver = new ResizeObserver(() => {
      const next = block.parentElement?.clientWidth || 0;
      if (!next || Math.abs(next - columnWidth) < 1) return;
      columnWidth = next;
      cancelAnimationFrame(columnFrame);
      columnFrame = requestAnimationFrame(() => {
        if (currentCard.layoutVersion === 2) fitWidth = 0;
        applyWidth();
        applyFrameHeight();
        askFrameToResize();
      });
    });
    async function load() {
      const requestId = ++loadRequest;
      try {
        const request = { sessionId, cardId: currentCard.cardId };
        if (pinnedRevision !== null) request.revision = pinnedRevision;
        const result = window.dshDesktop.visualizeGet
          ? await window.dshDesktop.visualizeGet(request)
          : await window.dshDesktop.conversationCommand({
            engine, action: 'visualize-get', payload: request,
          });
        if (disposed || requestId !== loadRequest) return false;
        if (!columnTarget && block.parentElement) {
          columnTarget = block.parentElement;
          columnWidth = columnTarget.clientWidth;
          columnObserver.observe(columnTarget);
        }
        // A card deleted from its menu leaves its transcript row behind. That
        // row must render as an intentional "deleted" placeholder, not as a
        // red load failure.
        if (result?.deleted === true) {
          showDeleted(tr('This card was deleted. Ask the agent to create a new one if you still need it.'));
          return false;
        }
        if (!result?.ok || !result.card?.html) throw new Error(result?.error || 'Visualization not available');
        if (request.revision !== undefined && Number.isSafeInteger(result.card.revision)
            && request.revision !== result.card.revision) throw new Error('Card version is unavailable');
        if (!frame) {
          frame = document.createElement('iframe');
          frame.className = 'visualize-frame';
          frame.setAttribute('sandbox', 'allow-scripts');
          frame.setAttribute('referrerpolicy', 'no-referrer');
          frame.addEventListener('load', onFrameLoad);
          frameWrap.replaceChildren(frame);
        }
        currentCard = { ...currentCard, ...result.card };
        historicalSnapshot = result.card.historical === true;
        currentHtml = String(result.card.html);
        // A past snapshot has no state of its own, and its view must not adopt
        // or write back to the live card's shared interaction state.
        if (historicalSnapshot) currentState = {};
        else if (!stateLoaded) {
          currentState = normalizeState(result.card.state) || {};
          stateLoaded = true;
        }
        menuButtons.reset.hidden = historicalSnapshot;
        applyHeader(currentCard);
        staleBanner.hidden = result.card.externalEdit !== true;
        if (result.card.externalEdit === true) {
          staleText.textContent = tr('This card file was changed outside Camellia. '
            + 'Ask the agent to update it through camellia_visualize so the conversation records the change.');
          staleRevert.hidden = result.card.canRestore === false;
        } else {
          staleRevert.hidden = true;
        }
        refreshCardLabels();
        frame.setAttribute('title', currentCard.title);
        contentHeight = currentCard.mode === 'wide' ? 560 : 420;
        applyFrameHeight();
        currentTheme = resolvedTheme();
        renderDocument();
        return true;
      } catch (error) {
        if (disposed || requestId !== loadRequest) return false;
        const failure = document.createElement('div');
        failure.className = 'visualize-error';
        failure.textContent = tr(error.message || 'Could not load visualization');
        frame?.removeEventListener('load', onFrameLoad);
        frame = null;
        currentHtml = '';
        renderedDocument = '';
        frameWrap.replaceChildren(failure);
        onStatus(failure.textContent);
        return false;
      }
    }
    void load();
    syncPresent();
    block.flushVisualizeState = () => flushStateSave();
    block.getVisualizeState = () => normalizeState(currentState) || {};
    block.showVisualizeDeleted = () => showDeleted(tr('This card was deleted. Ask the agent to create a new one if you still need it.'));
    block.archiveVisualize = revision => {
      if (disposed || historicalSnapshot || pinnedRevision === null || !(revision > pinnedRevision)) return;
      historicalSnapshot = true;
      pendingState = null;
      currentState = {};
      menuButtons.reset.hidden = true;
      refreshNetworkButton();
      void load();
    };
    block.disposeVisualize = () => {
      if (disposed) return;
      disposed = true;
      hidePresentMenu();
      if (menu.showPopover) hideFloatingMenu();
      void flushStateSave();
      // Break the chain's captured reference: an in-flight save keeps this
      // closure (and the whole card) reachable until IPC resolves.
      stateSaveChain = Promise.resolve();
      pendingState = null;
      cancelAnimationFrame(columnFrame);
      cancelAnimationFrame(refitFrame);
      clearTimeout(refitTimer);
      refitFrame = 0;
      refitTimer = 0;
      columnObserver.disconnect();
      window.removeEventListener('message', onMessage);
      document.removeEventListener('fullscreenchange', syncPresent);
      window.removeEventListener('camellia:language', refreshCardLabels);
      window.removeEventListener('camellia:visualize-network', syncNetworkApproval);
      document.removeEventListener('pointerdown', closeMoreOnOutsideClick, true);
      document.removeEventListener('pointerdown', onPresentPointerDown, true);
      document.removeEventListener('keydown', onPresentKeyDown, true);
      window.removeEventListener('blur', dismissPresentMenu);
      window.removeEventListener('resize', dismissPresentMenu);
      themeObserver.disconnect();
      mediaTheme?.removeEventListener?.('change', onSystemTheme);
      // Drop the frame explicitly. A detached iframe keeps its document and the
      // load listener closure (which captures this card) alive until the
      // element itself is discarded, so 30 mounted-and-removed cards retained
      // all 30. Replacing the wrapper's children releases the document.
      if (frame) {
        frame.removeEventListener('load', onFrameLoad);
        frame.removeAttribute('src');
        frame.remove();
        frame = null;
      }
      currentHtml = '';
      renderedDocument = '';
      if (--mountedCards === 0) { removalObserver?.disconnect(); removalObserver = null; }
    };
    block.updateVisualize = next => {
      if (disposed) return;
      const previousRevision = Number.isSafeInteger(currentCard.revision) ? currentCard.revision : 0;
      const nextRevision = Number.isSafeInteger(next.revision) ? next.revision : previousRevision;
      if (nextRevision < previousRevision) return;
      if (nextRevision > previousRevision) {
        pinnedRevision = pinned ? nextRevision : null;
        historicalSnapshot = false;
        stateLoaded = false;
      }
      currentCard = { ...currentCard, ...next };
      applyHeader(currentCard);
      refreshCardLabels();
      if (nextRevision === previousRevision) return;
      renderedDocument = '';
      void load();
    };
    watchCardRemoval();
    return block;
  }

  window.CamelliaVisualize = { parse, mount, previewRevision, documentFor: frameDocument };
})();
