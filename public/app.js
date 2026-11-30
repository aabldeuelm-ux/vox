const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const DOC_IMAGE_TYPES=new Set(['image/jpeg','image/png','image/webp']), MAX_DOC_IMAGE_BYTES=8*1024*1024, MAX_PDF_BYTES=8*1024*1024, MAX_PDF_PAGES=5;
const CHAT_PAGE_IDS=['general','voice','farm','access','fix'];
const SPEECH_LANGS={'English':'en-IN','Hindi':'hi-IN','Kannada':'kn-IN','Tamil':'ta-IN','Telugu':'te-IN','Malayalam':'ml-IN','Marathi':'mr-IN','Bengali':'bn-IN'};
const STT_LANGS={'English':'en','Hindi':'hi','Kannada':'kn','Tamil':'ta','Telugu':'te','Malayalam':'ml','Marathi':'mr','Bengali':'bn'};
function safeRead(key,fallback){try{const raw=localStorage.getItem(key);return raw?JSON.parse(raw):fallback}catch{return fallback}}
function safeWrite(key,value,{notify=true}={}){try{localStorage.setItem(key,JSON.stringify(value));return true}catch{if(notify)toast('Browser storage is unavailable or full.');return false}}
function cleanRecords(value,fields){return Array.isArray(value)?value.filter(x=>x&&typeof x==='object'&&fields.every(f=>typeof x[f]==='string')).slice(0,200):[]}
const savedReminders=cleanRecords(safeRead('vox.reminders',[]),['id','title','when']);
const savedContacts=cleanRecords(safeRead('vox.contacts',[]),['id','name','phone']);
const savedHistories=safeRead('vox.history',{});
const state={page:'home',docImage:null,docPdf:null,docContext:null,visionImage:null,healthImage:null,stream:null,recorder:null,chunks:[],histories:savedHistories&&typeof savedHistories==='object'&&!Array.isArray(savedHistories)?savedHistories:{},speechRate:.95,reminders:savedReminders,contacts:savedContacts,prefs:safeRead('vox.prefs',{}),chatLast:'',chatBusy:{},chatControllers:{},historyGenerations:{},lastReplies:{},historyClearOwner:null,pendingTranscripts:{},cloud:{configured:false,authConfigured:false,authProjectConfigured:false,authenticated:false,user:null,ready:false,authCookiePresent:false,sessionDataCookiePresent:false,sessionStamp:'',sessionStampSupported:false,syncPaused:false,syncMessage:''}};
let cloudSyncTimer=null,cloudQueue=Promise.resolve(),cloudSessionEpoch=0,cloudSessionUser='',cloudSessionStampCached='',cloudPendingPushes=0,cloudAbortController=null,cloudReconciling=false,cloudSnapshotOwner='',cloudPendingSnapshot=null,cloudClearPending=false,cloudClearController=null;
function cloudActive(){return !!(state.cloud.authenticated&&state.cloud.configured)}
function cloudUserId(){return cloudActive()?(state.cloud.user?.id||''):''}
function cloudSessionStamp(){return cloudActive()?(state.cloud.sessionStamp||''):''}
function cloudSessionBound(){return cloudActive()&&state.cloud.sessionStampSupported!==false&&!!cloudUserId()&&!!cloudSessionStamp()}
function cloudSyncSuppressed(){return !!(state.cloud.syncPaused||state.cloud.sessionStampSupported===false)}
function cloudSuppressionMessage(){if(state.cloud.syncMessage)return state.cloud.syncMessage;if(state.cloud.sessionStampSupported===false)return'This VOX server does not support session-bound cloud saves. Update the server, then reload VOX. Your data is still saved in this browser.';return'Cloud saving is paused. Reload VOX data before saving again.'}
function cloudSnapshotOwnerMatches(){return !!(cloudActive()&&!!cloudSnapshotOwner&&cloudSnapshotOwner===cloudUserId())}
function cloudReadyForSession(){return cloudSessionBound()&&cloudSnapshotOwnerMatches()&&state.cloud.ready&&!cloudSyncSuppressed()&&!cloudClearPending}
function invalidateCloudQueue({preservePending=false}={}){if(preservePending&&cloudSnapshotOwnerMatches())cloudPendingSnapshot=snapshotForCloud();else if(preservePending)cloudPendingSnapshot=null;cloudSessionEpoch++;clearTimeout(cloudSyncTimer);cloudSyncTimer=null;cloudAbortController?.abort();cloudAbortController=null}
function noteCloudSession(){const id=cloudUserId(),stamp=cloudSessionStamp();if(id!==cloudSessionUser||stamp!==cloudSessionStampCached){const accountChanged=id!==cloudSessionUser;if(accountChanged&&(!cloudSnapshotOwner||cloudSnapshotOwner!==id)&&state.cloud.sessionStampSupported!==false){state.cloud.ready=false;state.cloud.syncPaused=true;state.cloud.syncMessage='Cloud sign-in changed. Reload VOX data for this account before saving again.';cloudPendingSnapshot=null}cloudSessionUser=id;cloudSessionStampCached=stamp;invalidateCloudQueue();updateCloudUi()}}
function pauseCloudSync(message,{keepPending=false}={}){state.cloud.ready=false;state.cloud.syncPaused=true;state.cloud.syncMessage=message||cloudSuppressionMessage();invalidateCloudQueue({preservePending:keepPending});updateCloudUi()}
function resumeCloudSync(){state.cloud.syncPaused=false;state.cloud.syncMessage='';updateCloudUi()}
function toIsoWhen(value){const d=new Date(value);return Number.isNaN(d.getTime())?String(value||''):d.toISOString()}
function toLocalInput(value){const d=new Date(value);if(Number.isNaN(d.getTime()))return '';return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
function persistLocal(){safeWrite('vox.reminders',state.reminders);safeWrite('vox.contacts',state.contacts);safeWrite('vox.history',state.histories);safeWrite('vox.prefs',state.prefs)}
function scheduleCloudSync(){if(!cloudActive()||!state.cloud.ready||cloudSyncSuppressed()||cloudClearPending)return;clearTimeout(cloudSyncTimer);cloudSyncTimer=setTimeout(()=>{cloudSyncTimer=null;pushCloudState(false).then(result=>{if(!result.ok&&!result.discarded&&!result.skipped)toast(result.error)})},900)}
function snapshotForCloud(){return {profile:{profile:state.prefs.profile||'standard',displayName:''},settings:{...state.prefs,theme:document.body.classList.contains('light')?'light':'dark'},reminders:state.reminders.map(r=>({id:r.id,title:r.title,when:toIsoWhen(r.when),notified:!!r.notified})),contacts:state.contacts.map(c=>({id:c.id,name:c.name,phone:c.phone})),histories:state.histories}}
const titles={home:['YOUR PERSONAL ACCESS SPACE','More independence, one conversation at a time.'],general:['GENERAL ASSISTANT','Ask anything, at your pace.'],farm:['FARM ASSISTANT','Practical farm questions, in plain language.'],access:['ACCESS WORKSPACE','Find the right VOX tool.'],fix:['FIX ASSISTANT','Troubleshoot safely, step by step.'],voice:['VOICE SPACE','A conversation, at your pace.'],documents:['DOCUMENT INTELLIGENCE','Make the fine print make sense.'],vision:['VISION STUDIO','Let me describe what you see.'],health:['HEALTH SPACE','Read health information more clearly.'],digital:['DIGITAL COMPANION','Everyday tasks, made easier.'],reminders:['PERSONAL REMINDERS','Keep important things in mind.'],contacts:['TRUSTED CONTACTS','People you choose, on your terms.'],settings:['ACCESSIBILITY & PREFERENCES','Make VOX work your way.']};
function toast(t){const el=$('#toast');el.textContent=t;el.classList.add('show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.classList.remove('show'),3200)}
function go(page){if(!titles[page])return;state.page=page;$$('.page').forEach(x=>x.classList.toggle('active',x.id===`page-${page}`));$$('[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===page));$('#eyebrow').textContent=titles[page][0];$('#pageHeading').textContent=titles[page][1];history.replaceState(null,'',`#${page}`);if(page==='reminders')renderReminders();if(page==='contacts')renderContacts();if(CHAT_PAGE_IDS.includes(page))renderHistory(page);if(page==='settings')refreshStatus();window.scrollTo({top:0,behavior:'smooth'});if(state.prefs.profile==='blind'&&page!=='voice')speak(`${titles[page][1]}`)}
$$('[data-page]').forEach(b=>b.addEventListener('click',()=>go(b.dataset.page)));$$('[data-goto]').forEach(b=>b.addEventListener('click',()=>go(b.dataset.goto)));$$('[data-prompt]').forEach(b=>b.addEventListener('click',()=>{const page=b.dataset.promptWorkspace||'general',cfg=cfgFor(page),historyKey=currentHistoryKey(page);if(state.chatBusy[historyKey]){const note='A reply is already in progress.';setFormStatus(page,note,'loading');toast(note);return}go(page);const input=$(cfg.input);if(input){input.value=b.dataset.prompt;input.focus()}sendWorkspaceMessage(page)}));$$('[data-fill]').forEach(b=>b.addEventListener('click',()=>{const input=$(`#${b.dataset.fill}Input`);if(input){input.value=b.dataset.value;input.focus()}}));
$('#settingsShortcut').onclick=()=>go('settings');$('#themeBtn').onclick=()=>{document.body.classList.toggle('light');localStorage.setItem('vox.theme',document.body.classList.contains('light')?'light':'dark');scheduleCloudSync()};if(localStorage.getItem('vox.theme')==='light')document.body.classList.add('light');
function speak(text){if(!('speechSynthesis'in window)||!window.SpeechSynthesisUtterance){toast('Read-aloud is not available in this browser. You can still read the text on screen.');return}try{speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(String(text||'').slice(0,5000));u.rate=Number($('#speechRate')?.value||state.prefs.rate||.95);u.lang=SPEECH_LANGS[$('#language').value]||'en-IN';speechSynthesis.speak(u)}catch{toast('Read-aloud could not start. The text is still available on screen.')}}
$('#introBtn').onclick=()=>speak('VOX is your voice-first accessibility companion. You can ask questions, read documents, describe images, draft messages and create reminders. Choose a tool or start a conversation.');
const CHAT_CONFIG={
  general:{workspace:'general',historyKey:'general',log:'#generalLog',input:'#generalInput',form:'#generalForm',send:'#generalSend',clear:'#generalClear',clearInput:'#generalClearInput',status:'#generalStatus',formStatus:'#generalFormStatus',hint:'#generalHint',start:'#generalStart',record:'#generalRecord',stop:'#generalStop',listen:'#generalListen',greeting:'Hello. Ask a question below and I will keep the conversation here.'},
  voice:{workspace:'general',historyKey:'general',log:'#chatLog',input:'#chatInput',send:'#sendChat',clear:'#clearChat',status:'#voiceStatus',hint:'#voiceHint',start:'#voiceStart',record:'#recordStart',stop:'#voiceStop',listen:'#voiceListen',greeting:'Hello. I’m here to help. What would you like to do?'},
  farm:{workspace:'farm',historyKey:'farm',log:'#farmLog',input:'#farmInput',send:'#farmSend',clear:'#farmClear',status:'#farmStatus',hint:'#farmHint',start:'#farmStart',record:'#farmRecord',stop:'#farmStop',listen:'#farmListen',greeting:'Tell me about your crop, soil, weather or livestock question. I will keep advice general and ask you to verify locally.'},
  access:{workspace:'access',historyKey:'access',log:'#accessLog',input:'#accessInput',send:'#accessSend',clear:'#accessClear',status:'#accessStatus',hint:'#accessHint',start:'#accessStart',record:'#accessRecord',stop:'#accessStop',listen:'#accessListen',greeting:'Which VOX tool do you need? I can guide you to Documents, Vision, Health or Digital Companion.'},
  fix:{workspace:'fix',historyKey:'fix',log:'#fixLog',input:'#fixInput',send:'#fixSend',clear:'#fixClear',status:'#fixStatus',hint:'#fixHint',start:'#fixStart',record:'#fixRecord',stop:'#fixStop',listen:'#fixListen',greeting:'Describe the device and what is wrong. I will suggest safe checks only.'}
};
function cfgFor(workspace){return CHAT_CONFIG[workspace]||CHAT_CONFIG.general}
function currentHistoryKey(configKey){const cfg=cfgFor(configKey);return cfg.historyKey||configKey}
function allHistoryKeys(){return [...new Set(Object.values(CHAT_CONFIG).map(cfg=>cfg.historyKey||cfg.workspace))]}
function setChatBusyUi(historyKey,busy){Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{if(currentHistoryKey(key)!==historyKey)return;const button=$(cfg.send);if(button){button.disabled=busy;if(busy)button.setAttribute('aria-busy','true');else button.removeAttribute('aria-busy')}const log=$(cfg.log);if(log){if(busy)log.setAttribute('aria-busy','true');else log.removeAttribute('aria-busy')}})}
function renderLogsForHistory(historyKey){Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{if(currentHistoryKey(key)===historyKey)renderHistory(key)})}
function setVoiceStateForHistory(historyKey,status,hint){Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{if(currentHistoryKey(key)===historyKey)setVoiceState(key,status,hint)})}
function setLastRepliesForHistory(historyKey,value){Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{if(currentHistoryKey(key)===historyKey)state.lastReplies[key]=value})}
function invalidateHistory(historyKey){state.historyClearOwner=null;delete state.pendingTranscripts[historyKey];const hadPendingReply=!!state.chatControllers[historyKey];state.chatControllers[historyKey]?.abort();delete state.chatControllers[historyKey];state.chatBusy[historyKey]=false;state.historyGenerations[historyKey]=(state.historyGenerations[historyKey]||0)+1;setChatBusyUi(historyKey,false);setLastRepliesForHistory(historyKey,'');setFormStatusForHistory(historyKey,'','idle');const speechHere=!!(recognitionActive&&(activeVoiceSession?.historyKey===historyKey||(!activeVoiceSession&&currentHistoryKey(activeVoiceWorkspace)===historyKey))),recordingHere=!!(state.recorder&&(state.recorder.state==='recording'||state.recorder.state==='paused')&&activeRecordingHistoryKey===historyKey);if(hadPendingReply&&!speechHere&&!recordingHere)setVoiceStateForHistory(historyKey,'VOX is ready','Choose how you want to communicate.')}
function setFormStatus(configKey,message,stateName='idle'){const cfg=cfgFor(configKey),el=cfg.formStatus&&$(cfg.formStatus);if(!el)return;el.textContent=message;el.dataset.state=stateName}
function setFormStatusForHistory(historyKey,message,stateName='idle'){Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{if(currentHistoryKey(key)===historyKey)setFormStatus(key,message,stateName)})}
function deliverPendingTranscripts(historyKey){
  const queued=state.pendingTranscripts[historyKey];
  if(!queued?.length||state.chatBusy[historyKey])return;
  for(let i=0;i<queued.length;i++){
    const item=queued[i],cfg=cfgFor(item.workspace||'general'),input=$(cfg.input);
    if(!input)continue;
    if(input.value.trim())return;
    input.value=item.text;queued.splice(i,1);
    setVoiceState(item.workspace||'general','Transcript ready','Your transcript is in the message box. Review it before sending.');
    setFormStatus(item.workspace||'general','Your transcript is ready in the message box.','success');
    if(!queued.length)delete state.pendingTranscripts[historyKey];
    return;
  }
}
function friendlyAiError(error){switch(error?.category){case'authentication':return'The server AI key needs attention.';case'rate_limit':return'The AI usage limit was reached. Try again shortly.';case'model':return'The AI model is unavailable. VOX will use a supported model when possible.';case'network':return'VOX could not reach the AI service. Check the server connection.';case'request_format':return'The AI provider rejected the request format.';case'response_format':return'The AI reply could not be read. Try again.';default:return error?.message||'The AI service is unavailable.'}}
function setVoiceState(workspace,status,hint){const cfg=cfgFor(workspace),statusEl=$(cfg.status),hintEl=$(cfg.hint);if(statusEl)statusEl.textContent=status;if(hintEl&&hint)hintEl.textContent=hint}
Object.values(CHAT_CONFIG).forEach(cfg=>{const input=$(cfg.input);if(input)input.addEventListener('input',()=>{if(!input.value.trim())deliverPendingTranscripts(cfg.historyKey||cfg.workspace)})});
function addChatBubble(selector,role,text){const log=$(selector);if(!log)return;const b=document.createElement('div');b.className=`bubble ${role}`;const strong=document.createElement('b');strong.textContent=role==='assistant'?'VOX':'YOU';const p=document.createElement('p');p.textContent=text;b.append(strong,p);log.append(b);log.scrollTop=log.scrollHeight}
function historyFor(configKey){const key=currentHistoryKey(configKey);if(!state.histories[key]||!Array.isArray(state.histories[key]))state.histories[key]=[];return state.histories[key]}
function saveHistories({sync=true}={}){const saved=safeWrite('vox.history',state.histories);if(sync)scheduleCloudSync();return saved}
function renderHistory(workspace){const cfg=cfgFor(workspace),log=$(cfg.log);if(!log)return;log.textContent='';const history=historyFor(workspace);if(!history.length){addChatBubble(cfg.log,'assistant',cfg.greeting);return}history.slice(-60).forEach(m=>addChatBubble(cfg.log,m.role,m.content))}
async function sendWorkspaceMessage(configKey='general'){
  const cfg=cfgFor(configKey),input=$(cfg.input),message=input?input.value.trim():'',historyKey=currentHistoryKey(configKey);
  if(state.chatBusy[historyKey]){const note='A reply is already in progress.';setFormStatus(configKey,note,'loading');setVoiceState(configKey,note,'Wait for the current answer, then try again.');toast(note);return}
  if(!message){const note='Type a question first.';setFormStatus(configKey,note,'error');setVoiceState(configKey,note,note);input?.focus();return}
  if(input)input.value='';
  const controller=new AbortController(),generation=state.historyGenerations[historyKey]||0;
  state.chatBusy[historyKey]=true;state.chatControllers[historyKey]=controller;
  setChatBusyUi(historyKey,true);
  setFormStatus(configKey,'VOX is thinking…','loading');
  setVoiceStateForHistory(historyKey,'VOX is thinking…','Waiting for the server AI service. Typing remains available.');
  const history=historyFor(configKey);
  history.push({role:'user',content:message});if(history.length>60)history.splice(0,history.length-60);saveHistories();
  renderLogsForHistory(historyKey);
  try{
    const r=await fetch('/api/assistant',{method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,body:JSON.stringify({message,language:$('#language').value,history:history.slice(-9,-1),workspace:cfg.workspace})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){const error=new Error(d.error||'Request failed');error.code=d.code;error.category=d.category;throw error}
    const answer=String(d.answer||'').trim();if(!answer){const error=new Error('The AI service returned an empty reply.');error.category='response_format';throw error}
    if(generation!==(state.historyGenerations[historyKey]||0))return;
    history.push({role:'assistant',content:answer});if(history.length>60)history.splice(0,history.length-60);saveHistories();
    renderLogsForHistory(historyKey);
    state.chatLast=answer;setLastRepliesForHistory(historyKey,answer);if($('#autoSpeak')?.checked&&!controller.signal.aborted)speak(answer);
    setVoiceStateForHistory(historyKey,'VOX is ready',`Answered by the ${d.workspace||cfg.workspace} workspace. You can type or speak again.`);
    setFormStatusForHistory(historyKey,'Reply ready. Ask another question when you are ready.','success');
  }catch(error){
    if(controller.signal.aborted||generation!==(state.historyGenerations[historyKey]||0))return;
    const detail=friendlyAiError(error);
    Object.entries(CHAT_CONFIG).forEach(([key,chatCfg])=>{if(currentHistoryKey(key)===historyKey)addChatBubble(chatCfg.log,'assistant',`VOX could not answer that just now. ${detail}`)});
    setVoiceStateForHistory(historyKey,'AI unavailable',detail);
    setFormStatusForHistory(historyKey,detail,'error');
    toast(detail);
  }finally{
    if(state.chatControllers[historyKey]===controller){
      delete state.chatControllers[historyKey];
      state.chatBusy[historyKey]=false;
      setChatBusyUi(historyKey,false);
      deliverPendingTranscripts(historyKey);
    }
  }
}
function clearWorkspaceHistory(configKey){
  const key=currentHistoryKey(configKey),clearId=Symbol('historyClear');
  invalidateHistory(key);state.histories[key]=[];
  const localSaved=saveHistories({sync:false});renderLogsForHistory(key);
  state.historyClearOwner=clearId;
  const ownsStatus=()=>state.historyClearOwner===clearId&&!state.chatBusy[key];
  const localMessage=localSaved?`${key} history cleared from this device.`:`${key} history could not be cleared from this device. Browser storage is unavailable or full.`;
  setVoiceStateForHistory(key,localSaved?'VOX is ready':'History not cleared',localMessage);
  setFormStatus(configKey,`${key} conversation cleared.`,localSaved?'success':'error');toast(localMessage);
  pushCloudState(false).then(result=>{
    if(result.ok&&result.storage){
      const message=localSaved?`${key} history cleared from this device and your Neon account.`:`${key} history cleared from your Neon account, but not from this device.`;
      if(ownsStatus())setVoiceStateForHistory(key,'VOX is ready',message);
      toast(message);
    }else if(localSaved&&!result.skipped&&!result.discarded&&!result.suppressed&&result.error){
      const message=`${key} history cleared from this device only. ${result.error}`;
      if(ownsStatus())setVoiceStateForHistory(key,'VOX is ready',message);
      toast(message);
    }
  });
}
const SpeechRec=window.SpeechRecognition||window.webkitSpeechRecognition;
let recognition=null,recognitionActive=false,activeVoiceWorkspace='general',activeRecordingWorkspace='general',activeRecordingHistoryKey='',activeDictationInput=null,activeVoiceSession=null,recordingSlotBusy=false,pendingRecordingStop=false;
if(SpeechRec){
  recognition=new SpeechRec();recognition.interimResults=false;recognition.continuous=false;
  recognition.onstart=()=>{recognitionActive=true;setVoiceState(activeVoiceWorkspace,'Listening…','Speak clearly. If this fails, type your request instead.')};
  recognition.onresult=e=>{const text=e.results?.[0]?.[0]?.transcript;if(!text)return;const session=activeVoiceSession;if(session&&session.generation!==(state.historyGenerations[session.historyKey]||0)){setVoiceState(session.workspace,'Input discarded','The conversation changed while listening. Please try again.');toast('Voice input was discarded because the conversation changed.');return}if(activeDictationInput){const target=$(activeDictationInput);if(target)target.value=(target.value?`${target.value} `:'')+text;activeDictationInput=null;toast('Dictated into the message box. Review it before any action.');return}const workspace=session?.workspace||activeVoiceWorkspace,cfg=cfgFor(workspace),input=$(cfg.input);if(text&&input){input.value=text;sendWorkspaceMessage(workspace)}};
  recognition.onerror=e=>{const messages={'not-allowed':'Microphone permission was denied. Type your request instead.','service-not-allowed':'Microphone service is blocked. Type your request instead.','no-speech':'No speech was detected. Try again or type.','audio-capture':'No microphone was found. Type your request instead.','network':'Speech recognition needs a network connection. Type your request instead.','aborted':'Listening stopped. Type or try again.'};const hint=messages[e.error]||`Speech input failed (${e.error}). Type your request instead.`;setVoiceState(activeVoiceWorkspace,'Voice input stopped',hint);toast(hint)};
  recognition.onend=()=>{recognitionActive=false;activeVoiceSession=null;activeDictationInput=null;setVoiceState(activeVoiceWorkspace,'VOX is ready','Choose how you want to communicate.')};
}
function startSpeech(workspace='general',dictationInput=null){
  const historyKey=currentHistoryKey(workspace);
  if(!recognition){setVoiceState(workspace,'Voice input unavailable','Browser speech recognition is not supported here. Use Record audio or type instead.');toast('Browser speech recognition is not supported here. Use Record audio or type instead.');return}
  recognition.lang=SPEECH_LANGS[$('#language').value]||'en-IN';
  const previousWorkspace=activeVoiceWorkspace,previousDictationInput=activeDictationInput;
  activeVoiceWorkspace=workspace;activeDictationInput=dictationInput;
  try{
    recognition.start();
    activeVoiceSession={workspace,historyKey,generation:state.historyGenerations[historyKey]||0,dictationInput};
  }catch{
    activeVoiceWorkspace=previousWorkspace;activeDictationInput=previousDictationInput;
    setVoiceState(workspace,'Voice input unavailable','Microphone is already active or was blocked. Type your request instead.');toast('Microphone is already active or was blocked.')
  }
}
function permissionErrorText(error){if(error?.name==='NotAllowedError'||error?.name==='PermissionDeniedError')return'Microphone permission was denied. Check browser settings or type instead.';if(error?.name==='NotFoundError'||error?.name==='DevicesNotFoundError')return'No microphone was found. Type your request instead.';return`Could not use the microphone (${error?.name||'error'}). Type your request instead.`}
async function startRecording(workspace='general'){
  const recordingWorkspace=workspace,recordingKey=currentHistoryKey(workspace),recordingGeneration=state.historyGenerations[recordingKey]||0;
  if(recordingSlotBusy){const hint='A recording is already in progress. Stop it before starting another.';setVoiceState(recordingWorkspace,'Recording already active',hint);toast(hint);return}
  recordingSlotBusy=true;pendingRecordingStop=false;
  activeRecordingWorkspace=recordingWorkspace;activeRecordingHistoryKey=recordingKey;
  if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){
    recordingSlotBusy=false;
    if(activeRecordingHistoryKey===recordingKey)activeRecordingHistoryKey='';
    const hint='Audio recording is not supported in this browser. Type your request instead.';setVoiceState(recordingWorkspace,'Recording unavailable',hint);toast(hint);return;
  }
  try{
    const stream=await navigator.mediaDevices.getUserMedia({audio:true});
    if(pendingRecordingStop){
      stream.getTracks().forEach(t=>t.stop());
      recordingSlotBusy=false;
      if(activeRecordingHistoryKey===recordingKey)activeRecordingHistoryKey='';
      setVoiceState(recordingWorkspace,'Stopped','Recording was cancelled. You can type or try again.');
      return;
    }
    const chunks=[],recorder=new MediaRecorder(stream);
    state.stream=stream;state.chunks=chunks;state.recorder=recorder;
    recorder.ondataavailable=e=>{if(e.data.size&&state.recorder===recorder)chunks.push(e.data)};
    recorder.onstop=async()=>{
      stream.getTracks().forEach(t=>t.stop());
      if(state.stream===stream)state.stream=null;
      if(activeRecordingHistoryKey===recordingKey)activeRecordingHistoryKey='';
      if(state.recorder===recorder){state.recorder=null;state.chunks=[]}
      recordingSlotBusy=false;
      const transcriptionStale=()=>recordingGeneration!==(state.historyGenerations[recordingKey]||0);
      if(transcriptionStale()){setVoiceState(recordingWorkspace,'Transcript discarded','The conversation changed while recording. Please try again.');toast('The transcript was discarded because the conversation changed.');return}
      const cfg=cfgFor(recordingWorkspace),blob=new Blob(chunks,{type:recorder.mimeType||'audio/webm'});
      if(blob.size>8*1024*1024){setVoiceState(recordingWorkspace,'Recording too large','Recording exceeded 8 MB. Try a shorter recording or type instead.');toast('Recording is too large. Try a shorter one.');return}
      setVoiceState(recordingWorkspace,'Transcribing audio…','Sending the recording to the server AI service.');
      try{
        const data=await toDataURL(blob),r=await fetch('/api/transcribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({audio:data,mimeType:blob.type,language:STT_LANGS[$('#language').value]||'en'})}),d=await r.json();
        if(!r.ok)throw Error(d.error||'Transcription failed');
        if(transcriptionStale()){setVoiceState(recordingWorkspace,'Transcript discarded','The conversation changed while transcribing. Please try again.');toast('The transcript was discarded because the conversation changed.');return}
        const transcript=d.text||'';
        if(transcript.trim()&&state.chatBusy[recordingKey]){
          (state.pendingTranscripts[recordingKey]??=[]).push({workspace:recordingWorkspace,text:transcript});
          const note='A reply is already in progress. Your transcript is saved.';
          setVoiceState(recordingWorkspace,'Transcript saved',note);setFormStatus(recordingWorkspace,note,'loading');toast(note);return;
        }
        const input=$(cfg.input);if(input)input.value=transcript;
        if(transcript.trim())await sendWorkspaceMessage(recordingWorkspace);else setVoiceState(recordingWorkspace,'No words detected','No words were transcribed. Type your request instead.');
      }catch(e){if(transcriptionStale())return;setVoiceState(recordingWorkspace,'Transcription unavailable',e.message);toast(e.message)}
    };
    recorder.start();setVoiceState(recordingWorkspace,'Recording…','Click Stop to finish. Typed input is always available.');
  }catch(error){
    recordingSlotBusy=false;
    state.stream?.getTracks().forEach(t=>t.stop());state.stream=null;state.recorder=null;state.chunks=[];
    if(activeRecordingHistoryKey===recordingKey)activeRecordingHistoryKey='';
    const hint=permissionErrorText(error);setVoiceState(recordingWorkspace,'Microphone unavailable',hint);toast(hint)
  }
}
function stopVoice(workspace='general'){
  pendingRecordingStop=true;
  if(recognitionActive)recognition?.stop();
  if(state.recorder?.state==='recording')state.recorder.stop();
  if('speechSynthesis'in window)speechSynthesis.cancel();
  setVoiceState(workspace,'Stopped','Voice input and read-aloud stopped. You can type instead.');
}
Object.entries(CHAT_CONFIG).forEach(([configKey,cfg])=>{
  const submit=()=>sendWorkspaceMessage(configKey);
  const form=cfg.form&&$(cfg.form);
  if(form)form.addEventListener('submit',e=>{e.preventDefault();submit()});
  else if($(cfg.send))$(cfg.send).onclick=submit;
  $(cfg.input).addEventListener('keydown',e=>{if(e.isComposing)return;if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();submit()}});
  $(cfg.clear).onclick=()=>clearWorkspaceHistory(configKey);
  if(cfg.clearInput&&$(cfg.clearInput))$(cfg.clearInput).onclick=()=>{const input=$(cfg.input);if(input){input.value='';input.focus()}setFormStatus(configKey,'Input cleared.','success');deliverPendingTranscripts(cfg.historyKey||cfg.workspace)};
  $(cfg.start).onclick=()=>startSpeech(configKey);
  $(cfg.record).onclick=()=>startRecording(configKey);
  $(cfg.stop).onclick=()=>stopVoice(configKey);
  if(cfg.listen)$(cfg.listen).onclick=()=>state.lastReplies[configKey]?speak(state.lastReplies[configKey]):toast('Ask VOX something first.');
  renderHistory(configKey);
});
$('#messageDictate').onclick=()=>{go('digital');startSpeech('general','#messageText')};
function toDataURL(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file)})}
function isPdfFile(file){return file.type==='application/pdf'||/\.pdf$/i.test(file.name||'')}
async function countPdfPages(file){const bytes=new Uint8Array(await file.arrayBuffer());if(new TextDecoder('latin1').decode(bytes.slice(0,5))!=='%PDF-')return 0;const raw=new TextDecoder('latin1').decode(bytes),matches=raw.match(/\/Type\s*\/Page\b/g);return matches?matches.length:0}
async function previewDocPdf(file){if(file.size>MAX_PDF_BYTES){toast('PDF must be under 8 MB.');return}if(await file.slice(0,5).text()!=='%PDF-'){toast('Choose a valid PDF file.');return}const pages=await countPdfPages(file);if(pages>MAX_PDF_PAGES){toast(`PDF has at least ${pages} pages. VOX supports up to ${MAX_PDF_PAGES} pages.`);return}const data=await toDataURL(file);state.docPdf=data;state.docImage=null;$('#docPreview').textContent=`PDF selected${pages?` · ${pages} page${pages===1?'':'s'} detected`:''}`;$('#docPreview').classList.remove('hidden')}
async function previewFile(file,kind){if(!file)return;if(kind==='doc'&&isPdfFile(file))return previewDocPdf(file);if(kind==='doc')state.docPdf=null;const supported=kind==='doc'?DOC_IMAGE_TYPES.has(file.type):file.type.startsWith('image/');if(!supported){toast(kind==='doc'?'Please choose a JPG, PNG or WEBP document image.':'Please choose an image file.');return}if(file.size>MAX_DOC_IMAGE_BYTES){toast('Image must be under 8 MB.');return}return toDataURL(file).then(data=>{if(kind==='doc'){state.docImage=data;$('#docPreview').innerHTML=`<img src="${data}" alt="Selected document preview">`;$('#docPreview').classList.remove('hidden')}if(kind==='vision'){state.visionImage=data;$('#visionPreview').innerHTML=`<img src="${data}" alt="Selected image for visual analysis">`;$('#visionPreview').classList.remove('hidden');$('#visionAnalyze').disabled=false}if(kind==='health'){state.healthImage=data;$('#healthPreview').innerHTML=`<img src="${data}" alt="Selected medicine label">`;$('#healthPreview').classList.remove('hidden');$('#healthAnalyze').disabled=false}})}
$('#docFile').onchange=e=>previewFile(e.target.files[0],'doc');$('#visionFile').onchange=e=>previewFile(e.target.files[0],'vision');$('#healthFile').onchange=e=>previewFile(e.target.files[0],'health');
function pretty(obj){if(typeof obj==='string')return obj;let out='';for(const [k,v] of Object.entries(obj||{})){const label=k.replace(/([A-Z])/g,' $1').replace(/^./,c=>c.toUpperCase());out+=`\n${label}\n`;if(Array.isArray(v))out+=v.map(x=>typeof x==='object'?`• ${Object.entries(x).map(([a,b])=>`${a}: ${b}`).join(' · ')}`:`• ${x}`).join('\n');else if(v&&typeof v==='object')out+=Object.entries(v).map(([a,b])=>`• ${a}: ${b}`).join('\n');else out+=String(v??'Not visible')}return out.trim()}
async function analyzeImage(data,task){const r=await fetch('/api/analyze-image',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image:data,task,language:$('#language').value})});const d=await r.json();if(!r.ok)throw Error(d.error||'Image analysis failed');return d.result}
function addDocBubble(role,text){const b=document.createElement('div');b.className=`bubble ${role}`;const strong=document.createElement('b');strong.textContent=role==='assistant'?'VOX':'YOU';const p=document.createElement('p');p.textContent=text;b.append(strong,p);$('#docFollowLog').append(b);$('#docFollowLog').scrollTop=$('#docFollowLog').scrollHeight}

function renderDocumentResult(result){
  const out=$('#docResult'),spoken=[];
  out.classList.remove('empty');out.textContent='';
  const add=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;out.append(el);spoken.push(text);return el};
  const addList=(title,items,fmt,empty)=>{add('b',title);if(!items.length){add('p',empty);return}const ul=document.createElement('ul');items.forEach(item=>{const li=document.createElement('li');li.textContent=fmt(item);ul.append(li);spoken.push(li.textContent)});out.append(ul)};
  add('h3',result.title||'Document explanation');
  add('p',result.summary||'No summary was available.');
  addList('Important dates',result.dates,d=>`${d.label}: ${d.value}${d.confidence&&d.confidence!=='unclear'?` (${d.confidence} confidence)`:''}`,'No clearly stated dates found.');
  addList('Amounts',result.amounts,a=>`${a.label}: ${a.value}${a.confidence&&a.confidence!=='unclear'?` (${a.confidence} confidence)`:''}`,'No clearly stated amounts found.');
  addList('Suggested next steps',result.nextSteps,x=>x,'No specific next steps were found in the document.');
  addList('Unclear or uncertain details',result.uncertainties,x=>x,'No uncertainties were reported by the analysis.');
  if(result.missingInformation.length)addList('Information not present in the document',result.missingInformation,x=>x,'');
  add('p',`Check these extracted details against the original document before acting. ${result.verificationNote||''}`.trim());
  if(result.safetyNote)add('p',result.safetyNote);
  return spoken.join('\n');
}

function documentContextText(){const r=state.docContext.result;return `Use only these extracted details from the document the user is asking about. If the answer is not supported by them, say you do not know and tell the user to check the original document.\nTitle: ${r.title}\nSummary: ${r.summary}\nDates: ${r.dates.map(d=>`${d.label}: ${d.value}`).join('; ')||'none found'}\nAmounts: ${r.amounts.map(a=>`${a.label}: ${a.value}`).join('; ')||'none found'}\nNext steps: ${r.nextSteps.join('; ')||'none found'}\nUncertainties: ${r.uncertainties.join('; ')||'none reported'}`}

function findReminderSuggestion(result){
  const dates=result.dates||[],titleBase=(result.title||'Document').slice(0,80);
  const usable=dates.find(d=>typeof d.isoDate==='string'&&/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(d.isoDate));
  if(usable){const when=usable.isoDate.length===10?`${usable.isoDate}T09:00`:usable.isoDate,title=`${titleBase}: ${usable.label}`.slice(0,120);return {title,when,message:`Proposed reminder: ${title} — ${when.replace('T',' ')}. Nothing is saved yet. Review it in Reminders, then press Save reminder to confirm.`}}
  if(dates.length)return {title:`${titleBase}: review document date`.slice(0,120),when:'',message:`A date was mentioned (${dates.map(d=>d.value).join('; ').slice(0,200)}), but VOX could not prepare an exact reminder time. Review it in Reminders and choose the time yourself.`};
  return null;
}

function prepareDocReminder(){const s=state.docContext?.reminder;go('reminders');if(s?.title)$('#remTitle').value=s.title;if(s?.when)$('#remWhen').value=s.when;$('#remTitle').focus();toast('Review the prefilled reminder, then press Save reminder to confirm.')}

async function sendDocFollowup(){
  const input=$('#docFollowInput'),question=input.value.trim();
  if(!question||!state.docContext)return;
  input.value='';addDocBubble('user',question);
  const history=state.docContext.followHistory.slice(-6);
  state.docContext.followHistory.push({role:'user',content:question});
  $('#docFollowStatus').textContent='VOX is thinking…';
  try{
    const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:`${documentContextText()}\n\nQuestion: ${question}`,language:$('#language').value,history})});
    const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');
    addDocBubble('assistant',d.answer);state.docContext.followHistory.push({role:'assistant',content:d.answer});
  }catch(e){addDocBubble('assistant',`${e.message}. AI follow-up needs server-side configuration; the explanation above is still available.`);toast(e.message)}
  finally{$('#docFollowStatus').textContent='VOX is ready'}
}

$('#docAnalyze').onclick=async()=>{
  const text=$('#docText').value.trim(),image=state.docImage,pdf=state.docPdf,out=$('#docResult'),btn=$('#docAnalyze');
  if(!image&&!pdf&&!text){out.classList.remove('empty');out.textContent='Choose a JPG, PNG or WEBP document image, a text-based PDF, or paste document text first.';toast('Choose a document image, a PDF, or paste text first.');return}
  btn.disabled=true;out.classList.remove('empty');out.textContent=pdf?'Reading this PDF with AI…':'Reading this document with AI…';
  $('#docActions').classList.add('hidden');$('#docReminderSuggestion').classList.add('hidden');$('#docFollowPanel').classList.add('hidden');
  try{
    const endpoint=pdf?'/api/explain-pdf':'/api/explain-document',body=pdf?{pdf,language:$('#language').value}:{image:image||undefined,text:image?undefined:text,language:$('#language').value};
    const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const d=await r.json();if(!r.ok)throw Error(d.error||'Document analysis failed');
    const spoken=renderDocumentResult(d.result);
    state.docContext={result:d.result,source:d.source,spokenText:spoken,followHistory:[],reminder:findReminderSuggestion(d.result)};
    $('#docActions').classList.remove('hidden');
    $('#docFollowLog').textContent='';$('#docFollowInput').value='';$('#docFollowStatus').textContent='VOX is ready';$('#docFollowPanel').classList.remove('hidden');
    const s=state.docContext.reminder;
    if(s){$('#docReminderPreview').textContent=s.message;$('#docReminder').classList.remove('hidden');$('#docReminderSuggestion').classList.remove('hidden')}else{$('#docReminder').classList.add('hidden');$('#docReminderSuggestion').classList.add('hidden')}
    toast(pdf?'PDF explanation ready. Check it against the original.':'Document explanation ready. Check it against the original.');
  }catch(e){
    out.textContent=e.message;toast(e.message);state.docContext=null;
    $('#docActions').classList.add('hidden');$('#docReminderSuggestion').classList.add('hidden');$('#docFollowPanel').classList.add('hidden');
  }finally{btn.disabled=false}
};
$('#docSpeak').onclick=()=>speak(state.docContext?.spokenText||$('#docResult').innerText);$('#docReminder').onclick=prepareDocReminder;$('#docFollowSend').onclick=sendDocFollowup;$('#docFollowInput').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendDocFollowup()}});
$('#visionAnalyze').onclick=async()=>{if(!state.visionImage)return;const out=$('#visionResult');out.classList.remove('empty');out.textContent='Analyzing image…';try{const result=pretty(await analyzeImage(state.visionImage,$('#visionTask').value));out.textContent=result;speak(result)}catch(e){out.textContent=e.message;toast(e.message)}};
$('#healthAnalyze').onclick=async()=>{if(!state.healthImage)return;const out=$('#healthResult');out.classList.remove('empty');out.textContent='Reading visible label text…';try{out.textContent=pretty(await analyzeImage(state.healthImage,'medicine'))}catch(e){out.textContent=e.message;toast(e.message)}};
$('#cameraOpen').onclick=async()=>{try{state.stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});$('#camera').srcObject=state.stream;$('#cameraWrap').classList.remove('hidden')}catch(e){toast('Could not open camera. Check browser permission.')}};function stopCamera(){state.stream?.getTracks().forEach(t=>t.stop());state.stream=null;$('#cameraWrap').classList.add('hidden')}$('#cameraClose').onclick=stopCamera;$('#cameraCapture').onclick=async()=>{const v=$('#camera'),c=document.createElement('canvas');c.width=v.videoWidth;c.height=v.videoHeight;c.getContext('2d').drawImage(v,0,0);state.visionImage=c.toDataURL('image/jpeg',.86);$('#visionPreview').innerHTML=`<img src="${state.visionImage}" alt="Captured image">`;$('#visionPreview').classList.remove('hidden');$('#visionAnalyze').disabled=false;stopCamera()};
let pendingWhatsAppText='';
$('#messageListen').onclick=()=>speak($('#messageText').value.trim()||'There is no message to read yet.');
$('#messageWhatsApp').onclick=()=>{const t=$('#messageText').value.trim();if(!t){toast('Write or dictate a message first.');return}pendingWhatsAppText=t;$('#messageReviewText').textContent=t;$('#messageReview').classList.remove('hidden');toast('Review the message, then confirm if you want a WhatsApp draft.')};
$('#messageReviewCancel').onclick=()=>{pendingWhatsAppText='';$('#messageReview').classList.add('hidden');toast('No WhatsApp draft was opened.')};
$('#messageReviewOpen').onclick=()=>{if(!pendingWhatsAppText)return;window.open(`https://wa.me/?text=${encodeURIComponent(pendingWhatsAppText)}`,'_blank','noopener,noreferrer');$('#messageReview').classList.add('hidden');toast('WhatsApp draft opened. Check it and send it yourself.')};
$('#readText').onclick=()=>{const t=$('#readerText').value.trim();if(t)speak(t);else toast('Paste some text first.')};$('#stopSpeech').onclick=()=>{if('speechSynthesis'in window)speechSynthesis.cancel();toast('Read-aloud stopped.')};
function reminderResultLabel(result){return result.cloud&&result.local?'Neon and this device':result.cloud?'your Neon account only':'this browser only'}
function reminderStateOrigin(){return {list:state.reminders,epoch:cloudSessionEpoch,user:cloudSessionUser,owner:cloudSnapshotOwner}}
function reminderStateUnchanged(origin){return state.reminders===origin.list&&cloudSessionEpoch===origin.epoch&&cloudSessionUser===origin.user&&cloudSnapshotOwner===origin.owner}
function saveReminders(options={}){
  const localSaved=safeWrite('vox.reminders',state.reminders,{notify:false});renderReminders();
  const status=$('#reminderSync');
  if(!options.sync){scheduleCloudSync();return Promise.resolve({ok:localSaved,local:localSaved,cloud:false,error:localSaved?'':'Browser storage is unavailable or full.'})}
  if(status){status.textContent=cloudActive()?'Saving to Neon…':localSaved?'Saved in this browser only.':'Not saved. Browser storage is unavailable.';status.dataset.state=cloudActive()?'loading':(localSaved?'success':'error')}
  return pushCloudState(false).then(result=>{
    const cloudSaved=!!(result.ok&&!result.skipped&&result.storage);
    const cloudError=cloudSaved||result.skipped?'':(result.error||'');
    const localError=localSaved?'':'Browser storage is unavailable or full.';
    const error=[localError,cloudError].filter(Boolean).join(' ');
    const ok=localSaved||cloudSaved;
    if(status){
      status.textContent=ok?(cloudSaved&&localSaved?'Saved to Neon and this device.':cloudSaved?'Saved to Neon only. Browser storage is unavailable.':`Saved in this browser only.${cloudError?` ${cloudError}`:''}`):`Not saved. ${error}`;
      status.dataset.state=ok?'success':'error';
    }
    return {...result,ok,local:localSaved,cloud:cloudSaved,cloudError,error:ok?'':error};
  });
}
function renderReminders(){const render=target=>{const el=$(target);if(!el)return;if(!state.reminders.length){el.textContent='No reminders saved yet.';return}el.textContent='';[...state.reminders].sort((a,b)=>a.when.localeCompare(b.when)).forEach(r=>{const when=new Date(r.when);const row=document.createElement('div');row.className='reminder-item';const info=document.createElement('div');const b=document.createElement('b');b.textContent=r.title;const sm=document.createElement('small');sm.textContent=Number.isNaN(when.getTime())?r.when:when.toLocaleString();info.append(b,sm);const del=document.createElement('button');del.textContent='Remove';del.setAttribute('aria-label',`Remove reminder ${r.title}`);del.onclick=async()=>{const removed=r;state.reminders=state.reminders.filter(x=>x.id!==removed.id);const origin=reminderStateOrigin();const result=await saveReminders({sync:true});if(!result.ok&&reminderStateUnchanged(origin)&&!state.reminders.some(x=>x.id===removed.id)){state.reminders.push(removed);renderReminders()}toast(result.ok?`Reminder removed from ${reminderResultLabel(result)}.${result.cloudError?` ${result.cloudError}`:''}`:`Reminder was not removed. ${result.error}`)};row.append(info,del);el.append(row)})};render('#reminderList');render('#homeReminders')}
$('#remAdd').onclick=async()=>{
  const button=$('#remAdd'),title=$('#remTitle').value.trim(),when=$('#remWhen').value;
  if(button.disabled)return;
  if(!title||!when){toast('Enter a reminder and time.');return}
  if(state.reminders.length>=200){toast('VOX can keep up to 200 reminders. Remove one first.');return}
  const time=new Date(when);
  if(Number.isNaN(time.getTime())||time<new Date()){toast('Choose a valid future time.');return}
  const id=crypto.randomUUID();
  button.disabled=true;button.setAttribute('aria-busy','true');
  try{
    state.reminders.push({id,title,when});
    const origin=reminderStateOrigin();
    $('#remTitle').value='';$('#remWhen').value='';
    const result=await saveReminders({sync:true});
    if(!result.ok){
      if(reminderStateUnchanged(origin)){
        state.reminders=state.reminders.filter(r=>r.id!==id);renderReminders();
        if(!$('#remTitle').value)$('#remTitle').value=title;
        if(!$('#remWhen').value)$('#remWhen').value=when;
      }
      toast(`Reminder was not saved. ${result.error}`);
      return;
    }
    toast(`Reminder saved to ${reminderResultLabel(result)}.${result.cloudError?` ${result.cloudError}`:''} Alerts only work while the app is open.`);
    speak('Reminder saved.');
  }finally{button.disabled=false;button.removeAttribute('aria-busy')}
};
$('#remClearAll').onclick=async()=>{if(!state.reminders.length){toast('There are no reminders to clear.');return}if(!confirm(cloudActive()?'Delete all reminders from this device and your Neon account?':'Delete all reminders saved in this browser?'))return;const removed=state.reminders.slice();state.reminders=[];const origin=reminderStateOrigin();const result=await saveReminders({sync:true});if(!result.ok&&reminderStateUnchanged(origin)){const present=new Set(state.reminders.map(x=>x.id));let restored=false;for(const item of removed){if(!present.has(item.id)){state.reminders.push(item);restored=true}}if(restored)renderReminders()}toast(result.ok?`All reminders were deleted from ${reminderResultLabel(result)}.${result.cloudError?` ${result.cloudError}`:''}`:`Reminders were not deleted. ${result.error}`)};
$('#notifyEnable').onclick=async()=>{if(!('Notification'in window)){toast('Browser notifications are not supported here. Voice alerts still work while the page is open.');return}try{const p=await Notification.requestPermission();toast(p==='granted'?'Browser notifications enabled while the app is open.':'Notification permission was not granted. Voice alerts still work while the page is open.')}catch{toast('Notification permission could not be requested.')}};
renderReminders();
setInterval(()=>{const now=Date.now();let changed=false;state.reminders.filter(r=>!r.notified&&Number.isFinite(new Date(r.when).getTime())&&new Date(r.when).getTime()<=now).forEach(r=>{r.notified=true;changed=true;speak(`Reminder: ${r.title}`);if('Notification'in window&&Notification.permission==='granted')new Notification('VOX reminder',{body:r.title})});if(changed){safeWrite('vox.reminders',state.reminders);scheduleCloudSync()}},15000);
function saveContacts(){safeWrite('vox.contacts',state.contacts);renderContacts();scheduleCloudSync()}
function renderContacts(){const el=$('#contactList');if(!el)return;el.textContent='';if(!state.contacts.length){el.textContent='No trusted contacts added.';return}state.contacts.forEach(c=>{const row=document.createElement('div');row.className='reminder-item';const info=document.createElement('div');const b=document.createElement('b');b.textContent=c.name;const sm=document.createElement('small');sm.textContent=c.phone;info.append(b,sm);const del=document.createElement('button');del.textContent='Remove';del.setAttribute('aria-label',`Remove contact ${c.name}`);del.onclick=()=>{state.contacts=state.contacts.filter(x=>x.id!==c.id);saveContacts();toast('Contact removed.')};row.append(info,del);el.append(row)})}
$('#contactAdd').onclick=()=>{const name=$('#contactName').value.trim(),phone=$('#contactPhone').value.trim();if(!name||!phone){toast('Enter a name and phone number.');return}state.contacts.push({id:crypto.randomUUID(),name,phone});saveContacts();$('#contactName').value='';$('#contactPhone').value='';toast(`Contact saved ${cloudActive()?'to your Neon account and this device':'in this browser'}. VOX does not message or call contacts.`)};
$('#contactClearAll').onclick=()=>{if(!state.contacts.length){toast('There are no contacts to clear.');return}if(!confirm(cloudActive()?'Delete all trusted contacts from this device and your Neon account?':'Delete all trusted contacts saved in this browser?'))return;state.contacts=[];saveContacts();toast(cloudActive()?'All contacts were deleted from your Neon account and this device.':'All contacts were deleted from this browser.')};
$('#saveSettings').onclick=()=>{state.prefs={profile:$('#profile').value,rate:$('#speechRate').value,large:$('#largeText').checked,contrast:$('#highContrast').checked,motion:$('#reduceMotion').checked,autoSpeak:$('#autoSpeak').checked,language:$('#language').value};safeWrite('vox.prefs',state.prefs);applyPrefs();scheduleCloudSync();toast(`Accessibility preferences saved ${cloudActive()?'to your Neon account and this device':'in this browser'}.`)};
function applyPrefs(){const p=state.prefs;document.body.classList.toggle('large-text',!!p.large);document.body.classList.toggle('high-contrast',!!p.contrast);document.body.classList.toggle('reduce-motion',!!p.motion);document.body.classList.toggle('profile-blind',p.profile==='blind');document.body.classList.toggle('profile-elderly',p.profile==='elderly');$('#profileName').textContent=p.profile==='blind'?'Voice-first profile':p.profile==='elderly'?'Simplified profile':'Your companion';$('#profileMode').textContent=p.profile==='blind'?'Blind / low vision':p.profile==='elderly'?'Elderly / simplified':'Standard experience';$('#profile').value=p.profile||'standard';$('#speechRate').value=p.rate||.95;$('#largeText').checked=!!p.large;$('#highContrast').checked=!!p.contrast;$('#reduceMotion').checked=!!p.motion;$('#autoSpeak').checked=!!p.autoSpeak;if(p.language)$('#language').value=p.language}applyPrefs();
$('#language').addEventListener('change',()=>{state.prefs.language=$('#language').value;safeWrite('vox.prefs',state.prefs);scheduleCloudSync()});
$('#clearAllLocal').onclick=async()=>{
  const cloud=cloudActive();
  if(!confirm(cloud?'Delete all VOX data from this device and your Neon account? This cannot be undone.':'Delete all VOX data saved in this browser?'))return;
  if(cloud)pauseCloudSync('Clearing Neon cloud data…');else invalidateCloudQueue();
  state.cloud.ready=false;
  noteCloudSession();
  cloudPendingSnapshot=null;
  const startedUser=cloudSessionUser,startedStamp=cloudSessionStampCached,startedOwner=cloudSnapshotOwner,startedEpoch=cloudSessionEpoch;
  let cloudDeleted=false,cloudError='',storageError='',clearController=null;
  if(cloud){
    cloudClearPending=true;
    clearController=cloudClearController=new AbortController();
    if(!cloudSessionBound()||!startedUser||!startedStamp)cloudError='Cloud sign-in changed. Reload VOX data for this account before deleting cloud data.';
    else{
      try{
        const r=await fetch('/api/state',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedUserId:startedUser,expectedSession:startedStamp}),signal:clearController.signal});
        const d=await r.json().catch(()=>({}));
        if(r.ok)cloudDeleted=true;
        else if(d.code==='CLIENT_RELOAD_REQUIRED')cloudError='This browser tab is out of date. Reload VOX to continue cloud deletion.';
        else if(d.code==='CLEAR_SUPERSEDED')cloudError='A newer cloud clear replaced this request. No cloud data was deleted by this request.';
        else if(d.code==='SESSION_MISMATCH')cloudError='Cloud sign-in changed. Reload VOX data for this account before deleting cloud data.';
        else cloudError=d.error||'Neon data could not be deleted.';
      }catch{cloudError='Neon data could not be deleted.'}
    }
  }
  const ownsState=!cloud||(cloudUserId()===startedUser&&cloudSnapshotOwner===startedOwner&&cloudSessionEpoch===startedEpoch);
  if(ownsState){
    try{['vox.reminders','vox.contacts','vox.history','vox.prefs','vox.theme'].forEach(k=>localStorage.removeItem(k))}catch{storageError='Browser storage could not be cleared.'}
    state.reminders=[];state.contacts=[];allHistoryKeys().forEach(invalidateHistory);state.histories={};state.prefs={};state.chatLast='';state.lastReplies={};
    if(cloudDeleted&&!storageError){cloudSnapshotOwner=startedUser;cloudPendingSnapshot=null;state.cloud.ready=cloudSessionBound();resumeCloudSync()}
    else if(cloud)pauseCloudSync(storageError?`${storageError} Reload VOX data before saving again.`:cloudError||'Neon data could not be deleted. Reload VOX data before saving again.');
    else{state.cloud.syncPaused=false;state.cloud.syncMessage=''}
  }else{
    cloudClearPending=false;
    if(cloudClearController===clearController)cloudClearController=null;
    toast(cloudDeleted?`Neon data was deleted for the account that started clear-all. Local data was left unchanged because the account changed.`:`Neon data was not deleted. ${cloudError} Local data was left unchanged because the account changed.`);
    return;
  }
  cloudClearPending=false;
  if(cloudClearController===clearController)cloudClearController=null;
  document.body.classList.remove('light');applyPrefs();renderReminders();renderContacts();Object.keys(CHAT_CONFIG).forEach(renderHistory);updateCloudUi();
  if(cloud)toast(cloudDeleted?(storageError?`Neon data was deleted, but ${storageError} Reload VOX data before saving again.`:'All VOX data was deleted from your Neon account and this device.'):`Neon data was not deleted. ${cloudError} Local data was deleted from this device.`);
  else toast(storageError?`Browser storage could not be cleared. ${storageError}`:'All VOX data was deleted from this device.')
};

function updateCloudUi(){const active=cloudActive(),suppressed=cloudSyncSuppressed(),stale=!!(!active&&(state.cloud.authCookiePresent||state.cloud.sessionDataCookiePresent)),chip=$('#storageChip'),el=$('#cloudState'),signIn=$('#authSignIn'),signUp=$('#authSignUp'),signOut=$('#authSignOut'),upload=$('#cloudUpload'),reload=$('#cloudReload');if(chip){chip.textContent=active?(suppressed?'Storage: Neon sync paused':'Storage: Neon account'):'Storage: local only';chip.classList.toggle('offline',!active||suppressed)}if(el){if(active&&suppressed)el.textContent=cloudSuppressionMessage();else if(active)el.textContent=`Neon cloud storage is active for ${state.cloud.user?.email||state.cloud.user?.name||'your account'}. Changes sync automatically.`;else if(stale)el.textContent='A stale Neon sign-in cookie is present in this browser. Local storage is active; choose “Clear stale sign-in” to remove it.';else if(state.cloud.authConfigured&&state.cloud.authProjectConfigured===false)el.textContent='Neon Auth has no project configuration for this database branch. Re-enable Managed Better Auth in the Neon Console, then copy the current Auth URL and restart VOX. Local storage is active.';else if(state.cloud.configured&&!state.cloud.authConfigured)el.textContent='DATABASE_URL is configured, but Neon sign-in is not. Local mode is active; add NEON_AUTH_BASE_URL and NEON_AUTH_COOKIE_SECRET to enable sync.';else if(!state.cloud.configured)el.textContent='Local storage is active. Add DATABASE_URL and Neon Auth settings on the server to enable per-account sync.';else el.textContent='Neon is configured but not signed in. Local mode is active.'}if(signIn)signIn.classList.toggle('hidden',active);if(signUp)signUp.classList.toggle('hidden',active);if(signOut){signOut.classList.toggle('hidden',!(active||stale));signOut.textContent=stale?'Clear stale sign-in':'Sign out'}if(upload)upload.classList.toggle('hidden',!active);if(reload)reload.classList.toggle('hidden',!active)}
function applyCloudState(cloudState){const src=cloudState&&typeof cloudState==='object'?cloudState:{};const prefs=src.settings&&typeof src.settings==='object'?{...src.settings}:{};const theme=prefs.theme==='light'?'light':'dark';delete prefs.theme;state.prefs=prefs;if(src.profile?.profile&&!state.prefs.profile)state.prefs.profile=src.profile.profile;let themeCacheError='';try{localStorage.setItem('vox.theme',theme)}catch{themeCacheError='Browser theme could not be cached.'}document.body.classList.toggle('light',theme==='light');state.reminders=cleanRecords((Array.isArray(src.reminders)?src.reminders:[]).map(r=>({...r,when:toLocalInput(r.when)})),['id','title','when']).slice(0,200);state.contacts=cleanRecords(Array.isArray(src.contacts)?src.contacts:[],['id','name','phone']).slice(0,200);const histories={},seen=new Set();Object.entries(CHAT_CONFIG).forEach(([key,cfg])=>{const ws=cfg.historyKey||key;if(seen.has(ws))return;seen.add(ws);histories[ws]=cleanRecords(Array.isArray(src.histories?.[ws])?src.histories[ws]:[],['role','content']).slice(-60).map(m=>({role:m.role,content:m.content}))});allHistoryKeys().forEach(invalidateHistory);state.histories=histories;persistLocal();applyPrefs();renderReminders();renderContacts();Object.keys(CHAT_CONFIG).forEach(renderHistory);updateCloudUi();return {themeCacheError}}
async function pullCloudState(notify=true){
  const pendingSnapshot=(cloudPendingPushes>0||!!cloudSyncTimer)&&cloudSnapshotOwnerMatches()?snapshotForCloud():null;
  invalidateCloudQueue();
  const epoch=cloudSessionEpoch,userId=cloudSessionUser,sessionStamp=cloudSessionStampCached;
  try{
    const r=await fetch('/api/state',{cache:'no-store'});
    let d={},bodyReadFailed=false;
    try{d=await r.json()}catch{bodyReadFailed=true}
    if(epoch!==cloudSessionEpoch||cloudClearPending)return {ok:false,discarded:true};
    if(!r.ok)throw Error(d.error||'Neon data could not be loaded.');
    if(bodyReadFailed)throw Error('Neon cloud data could not be read.');
    if(d.sessionStampSupported!==true){pauseCloudSync('This VOX server does not support session-bound cloud saves. Update the server, then reload VOX. Your data is still saved in this browser.');return {ok:false,suppressed:true,error:cloudSuppressionMessage()}}
    if(!cloudSessionBound()||!userId||!sessionStamp||!d.user||d.user.id!==userId)return {ok:false,discarded:true};
    const {themeCacheError}=applyCloudState(d.state);
    state.cloud.sessionStampSupported=true;state.cloud.ready=true;cloudSnapshotOwner=userId;cloudPendingSnapshot=null;resumeCloudSync();
    const message=themeCacheError?`Neon cloud data loaded, but ${themeCacheError}.`:'Neon cloud data loaded on this device.';
    if(notify||themeCacheError)toast(message);
    return {ok:true,themeCacheError};
  }catch(e){
    if(pendingSnapshot&&epoch===cloudSessionEpoch&&userId===cloudSessionUser&&sessionStamp===cloudSessionStampCached&&cloudReadyForSession())enqueueCloudPush(snapshotForCloud(),cloudSnapshotOwner).catch(()=>{});
    throw e;
  }
}
function enqueueCloudPush(snapshot=snapshotForCloud(),owner=cloudSnapshotOwner,{clearPending=true}={}){
  const epoch=cloudSessionEpoch,userId=cloudSessionUser,sessionStamp=cloudSessionStampCached;
  if(!owner){const message='Cloud data has not been loaded for this account. Reload VOX data before saving again.';pauseCloudSync(message);return Promise.resolve({ok:false,discarded:true,error:message})}
  if(owner!==userId){const message='Cloud sign-in changed. Reload VOX data for this account before saving again.';pauseCloudSync(message);return Promise.resolve({ok:false,discarded:true,error:message})}
  cloudPendingPushes++;
  const job=cloudQueue.then(async()=>{
    if(epoch!==cloudSessionEpoch||cloudSyncSuppressed())return {ok:false,discarded:true,error:cloudSuppressionMessage()||'Cloud save skipped.'};
    if(owner!==cloudSessionUser||owner!==cloudSnapshotOwner)return {ok:false,discarded:true,error:'Cloud save skipped because the account changed.'};
    const controller=new AbortController();cloudAbortController=controller;
    try{
      const sessionResponse=await fetch('/api/session',{cache:'no-store',signal:controller.signal});
      const session=await sessionResponse.json().catch(()=>({}));
      if(controller.signal.aborted||epoch!==cloudSessionEpoch||owner!==cloudSnapshotOwner)return {ok:false,discarded:true,error:'Cloud save skipped because the account changed.'};
      if(!sessionResponse.ok)throw Error(session.error||'Neon session is unavailable.');
      if(session.sessionStampSupported===false){const message='This VOX server does not support session-bound cloud saves. Update the server, then reload VOX. Your data is still saved in this browser.';pauseCloudSync(message);return {ok:false,discarded:true,suppressed:true,error:message}}
      const sessionUser=session.authenticated&&session.databaseConfigured?(session.user?.id||''):'';
      const nextStamp=session.authenticated?(session.sessionStamp||''):'';
      if(!sessionUser||!nextStamp){const message='Cloud sign-in is no longer active. Reload VOX data before saving again.';pauseCloudSync(message);return {ok:false,discarded:true,accountMismatch:true,error:message}}
      if(sessionUser!==owner||owner!==userId){const message='Cloud sign-in changed. Reload VOX data for this account before saving again.';pauseCloudSync(message);return {ok:false,discarded:true,accountMismatch:true,error:message}}
      if(!cloudReadyForSession()||epoch!==cloudSessionEpoch)return {ok:false,discarded:true,error:'Cloud save skipped because the account changed.'};
      if(nextStamp!==sessionStamp){
        const message='Cloud sign-in changed; refreshing cloud sync.';
        state.cloud.sessionStamp=nextStamp;
        pauseCloudSync(message,{keepPending:true});
        noteCloudSession();
        return {ok:false,discarded:true,sessionMismatch:true,error:message};
      }
      const r=await fetch('/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...snapshot,expectedUserId:owner,expectedSession:sessionStamp}),signal:controller.signal});
      const d=await r.json().catch(()=>({}));
      if(controller.signal.aborted||epoch!==cloudSessionEpoch||owner!==cloudSnapshotOwner)return {ok:false,discarded:true,error:'Cloud save skipped because the account changed.'};
      if(!r.ok){
        if(d.code==='SESSION_MISMATCH'){
          const message='Cloud save paused while VOX refreshes your sign-in. Reload VOX data if saving does not resume.';
          pauseCloudSync(message);
          return {ok:false,discarded:true,sessionMismatch:true,error:message};
        }
        if(d.code==='CLIENT_RELOAD_REQUIRED'){
          const message='This browser tab is out of date. Reload VOX to continue cloud saving. Your data is still saved in this browser.';
          pauseCloudSync(message);
          return {ok:false,discarded:true,reloadRequired:true,error:message};
        }
        if(d.code==='CLEAR_IN_PROGRESS'){
          const message='A cloud clear is still finishing. Reload VOX data before saving again.';
          pauseCloudSync(message);
          return {ok:false,discarded:true,clearInProgress:true,error:message};
        }
        throw Error(d.error||'Neon data could not be saved.');
      }
      cloudSnapshotOwner=owner;
      if(clearPending)cloudPendingSnapshot=null;
      return {ok:true,storage:d.storage||'neon'};
    }catch(e){
      if(controller.signal.aborted||epoch!==cloudSessionEpoch)return {ok:false,discarded:true,error:'Cloud save skipped because the account changed.'};
      return {ok:false,error:e.message};
    }finally{if(cloudAbortController===controller)cloudAbortController=null}
  });
  cloudQueue=job.catch(()=>{});
  return job.finally(()=>{cloudPendingPushes=Math.max(0,cloudPendingPushes-1)});
}
async function reconcileCloudSession(snapshot=snapshotForCloud(),owner=cloudSnapshotOwner){
  if(cloudReconciling)return {ok:false,discarded:true,error:'Cloud save skipped while the sign-in is refreshing.'};
  if(!owner)return {ok:false,discarded:true,error:'Cloud data has not been loaded for this account. Reload VOX data before saving again.'};
  cloudReconciling=true;
  try{
    await refreshCloud({rebind:true,silent:true});
    const currentUser=cloudUserId();
    if(!currentUser||currentUser!==owner){const message='Cloud sign-in changed. Reload VOX data for this account before saving again.';pauseCloudSync(message);return {ok:false,discarded:true,error:message}}
    if(!cloudReadyForSession())return {ok:false,discarded:true,error:cloudSuppressionMessage()||'Cloud save skipped because the account or sign-in changed.'};
    resumeCloudSync();
    const acceptedSnapshot=cloudPendingSnapshot||snapshot;
    const result=await enqueueCloudPush(acceptedSnapshot,owner);
    if(result.ok){cloudSnapshotOwner=currentUser;if(cloudPendingSnapshot===acceptedSnapshot)cloudPendingSnapshot=null}
    return result;
  }catch(e){
    pauseCloudSync('Neon session could not be refreshed. Reload VOX data before saving again.',{keepPending:owner===cloudUserId()});
    return {ok:false,discarded:true,error:cloudSuppressionMessage()};
  }finally{cloudReconciling=false}
}
async function replayPendingCloudSnapshot(){
  if(cloudReconciling||!cloudPendingSnapshot||!cloudSnapshotOwner||!cloudSnapshotOwnerMatches()||!cloudReadyForSession())return false;
  const snapshot=cloudPendingSnapshot,owner=cloudSnapshotOwner;
  if(owner!==cloudUserId())return false;
  cloudReconciling=true;
  try{
    resumeCloudSync();
    const result=await enqueueCloudPush(snapshot,owner,{clearPending:false});
    if(result.ok){
      if(cloudPendingSnapshot===snapshot)cloudPendingSnapshot=null;
    }else if(!result.discarded){
      state.cloud.ready=false;state.cloud.syncPaused=true;
      state.cloud.syncMessage='Neon session could not be restored. Reload VOX data before saving again.';
      updateCloudUi();
    }
    return true;
  }finally{cloudReconciling=false}
}
async function pushCloudState(notify=true){
  if(!cloudActive()){
    const result={ok:true,skipped:true};
    if(notify)toast('VOX data saved in this browser.');
    return result;
  }
  if(cloudSyncSuppressed()){
    const result={ok:false,suppressed:true,error:cloudSuppressionMessage()};
    if(notify)toast(result.error);
    return result;
  }
  if(!state.cloud.ready){
    const result={ok:false,error:'Neon storage is not ready yet. Your changes are saved in this browser.'};
    if(notify)toast(result.error);
    return result;
  }
  noteCloudSession();
  if(!cloudReadyForSession()){
    const result={ok:false,discarded:true,error:cloudSuppressionMessage()||'Cloud save skipped because the account changed.'};
    if(notify)toast(result.error);
    return result;
  }
  const owner=cloudSnapshotOwner;
  if(!owner){const result={ok:false,discarded:true,error:'Cloud data has not been loaded for this account. Reload VOX data before saving again.'};if(notify)toast(result.error);return result}
  const snapshot=snapshotForCloud();
  let result=await enqueueCloudPush(snapshot,owner);
  if(result.sessionMismatch)result=await reconcileCloudSession(snapshot,owner);
  if(notify){
    if(result.ok&&result.storage)toast('VOX data saved to your Neon account.');
    else if(!result.ok&&(!result.discarded||result.accountMismatch||result.reloadRequired||result.suppressed||result.clearInProgress))toast(result.error);
  }
  return result;
}
async function refreshCloud(options={}){
  try{
    const r=await fetch('/api/session',{cache:'no-store'}),d=await r.json();
    if(!r.ok)throw Error(d.error||'Neon session is unavailable.');
    const authenticated=!!d.authenticated&&!!d.databaseConfigured;
    const supported=d.sessionStampSupported===true;
    const explicitPull=!!options.pull;
    const sessionUser=authenticated?(d.user?.id||''):'';
    const ownerMatches=!!cloudSnapshotOwner&&!!sessionUser&&cloudSnapshotOwner===sessionUser;
    const ownerSafe=!authenticated||explicitPull||ownerMatches;
    const knownUser=!!sessionUser&&state.cloud.authenticated&&state.cloud.user?.id===sessionUser;
    const recovering=!!cloudPendingSnapshot&&ownerMatches&&supported&&!!d.sessionStamp;
    const rebind=(!!options.rebind&&ownerSafe)||recovering;
    const sameUser=rebind?(knownUser&&ownerSafe):(!!state.cloud.ready&&knownUser&&ownerSafe);
    const ready=authenticated&&supported&&!!d.sessionStamp&&sameUser;
    const paused=!supported||(!explicitPull&&authenticated&&!ownerMatches)||(rebind&&!ready);
    const pauseMessage=paused?(!supported?'This VOX server does not support session-bound cloud saves. Update the server, then reload VOX. Your data is still saved in this browser.':(!ownerMatches?'Cloud sign-in changed. Reload VOX data for this account before saving again.':(state.cloud.syncMessage||'Cloud saving is paused. Reload VOX data before saving again.'))):'';
    state.cloud={configured:!!d.databaseConfigured,authConfigured:!!d.authConfigured,authProjectConfigured:!!d.authProjectConfigured,authenticated,user:authenticated?d.user:null,ready,authCookiePresent:!!d.authCookiePresent,sessionDataCookiePresent:!!d.sessionDataCookiePresent,sessionStamp:authenticated?(d.sessionStamp||''):'',sessionStampSupported:supported,syncPaused:paused?true:(rebind?false:!!state.cloud.syncPaused),syncMessage:paused?pauseMessage:(rebind?'':state.cloud.syncMessage)};
    noteCloudSession();
    if(cloudActive()&&!rebind&&!paused&&(options.pull||!sameUser))await pullCloudState(options.silent!==true);
    updateCloudUi();
    if(recovering)await replayPendingCloudSnapshot();
    return d;
  }catch(e){
    pauseCloudSync('Neon session is unavailable. Reload VOX data before saving again.',{keepPending:true});
    throw Error('Neon status is unavailable. Check that the VOX server is running.');
  }
}
function authErrorMessage(data,status){return data?.error?.message||data?.message||(typeof data?.error==='string'?data.error:`Sign-in request failed (${status}).`)}
async function authRequest(path,payload={}){const r=await fetch(`/api/auth/${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(authErrorMessage(data,r.status));return data}
async function submitAuth(path,payload,label){const msg=$('#authMessage');try{if(msg)msg.textContent='Working…';await authRequest(path,payload);$('#authPassword').value='';await refreshCloud({pull:true});if(msg)msg.textContent='';toast(`${label} complete. ${cloudActive()?'Neon cloud storage is active.':'Local mode remains active.'}`)}catch(e){if(msg)msg.textContent=e.message;toast(e.message)}}
if($('#authSignIn'))$('#authSignIn').onclick=()=>submitAuth('sign-in/email',{email:$('#authEmail').value.trim(),password:$('#authPassword').value},'Sign in');
if($('#authSignUp'))$('#authSignUp').onclick=()=>submitAuth('sign-up/email',{email:$('#authEmail').value.trim(),password:$('#authPassword').value,name:$('#authEmail').value.split('@')[0]},'Account created');
if($('#authSignOut'))$('#authSignOut').onclick=async()=>{const msg=$('#authMessage'),button=$('#authSignOut');let serverSignOutOk=false;try{if(button)button.disabled=true;if(msg)msg.textContent='Clearing sign-in…';await authRequest('sign-out');serverSignOutOk=true}catch(e){if(msg)msg.textContent=e.message}finally{invalidateCloudQueue();cloudSnapshotOwner='';cloudPendingSnapshot=null;state.cloud={...state.cloud,authenticated:false,user:null,ready:false,authCookiePresent:false,sessionDataCookiePresent:false,sessionStamp:'',syncPaused:false,syncMessage:''};persistLocal();updateCloudUi();if(button)button.disabled=false;const message=serverSignOutOk?'Signed out locally. Any stale Neon Auth cookie was cleared.':'Signed out locally, but the server sign-out was not confirmed.';if(msg)msg.textContent=message;toast(serverSignOutOk?'Signed out. Local data remains on this device.':'Signed out locally. Server sign-out was unconfirmed; check Neon sign-in status.');refreshStatus().catch(()=>{})}};
if($('#cloudUpload'))$('#cloudUpload').onclick=async()=>{if(!confirm("Replace this account's stored VOX data with the data on this device?"))return;noteCloudSession();const target=cloudUserId();if(!target||!cloudSessionBound()){toast('Cloud storage is not ready. Check Neon sign-in and try again.');return}if(cloudSnapshotOwner&&cloudSnapshotOwner!==target){const message='Cloud sign-in changed. Reload VOX data for this account before uploading.';pauseCloudSync(message);toast(message);return}cloudPendingSnapshot=null;invalidateCloudQueue();cloudSnapshotOwner=target;state.cloud.ready=true;if(cloudSyncSuppressed()){try{await refreshCloud({rebind:true,silent:true})}catch{}}await pushCloudState(true)};
if($('#cloudReload'))$('#cloudReload').onclick=async()=>{if(cloudClearPending){toast('Wait for the Neon clear to finish before reloading.');return}if(!confirm('Replace this device data with your Neon cloud data?'))return;try{await pullCloudState(true)}catch(e){toast(e.message)}};

async function refreshStatus(){
  const ai=$('#statusAi'),neon=$('#statusNeon'),account=$('#statusAccount'),chip=$('#aiChip');
  if(ai)ai.textContent='AI: checking server…';
  try{
    const [healthResponse,sessionResponse]=await Promise.all([fetch('/api/health',{cache:'no-store'}),fetch('/api/session',{cache:'no-store'})]);
    if(!healthResponse.ok||!sessionResponse.ok)throw Error('Status unavailable.');
    const d=await healthResponse.json(),session=await sessionResponse.json();
    const authenticated=!!session.authenticated&&!!session.databaseConfigured;
    const supported=session.sessionStampSupported===true;
    const sessionUser=authenticated?(session.user?.id||''):'';
    const ownerMatches=!!cloudSnapshotOwner&&!!sessionUser&&cloudSnapshotOwner===sessionUser;
    const knownUser=!!sessionUser&&state.cloud.authenticated&&state.cloud.user?.id===sessionUser;
    const recovering=!!cloudPendingSnapshot&&authenticated&&supported&&ownerMatches&&!!session.sessionStamp;
    const sameUser=recovering||(!!state.cloud.ready&&knownUser&&ownerMatches);
    const ownerMismatch=authenticated&&!ownerMatches;
    const paused=!supported||ownerMismatch||(!!state.cloud.syncPaused&&!recovering);
    const message=paused?(!supported?'This VOX server does not support session-bound cloud saves. Update the server, then reload VOX. Your data is still saved in this browser.':(ownerMismatch?'Cloud sign-in changed. Reload VOX data for this account before saving again.':(state.cloud.syncMessage||'Cloud saving is paused. Reload VOX data before saving again.'))):'';
    state.cloud={configured:!!d.neonConfigured,authConfigured:!!d.neonAuthConfigured,authProjectConfigured:!!d.neonAuthProjectConfigured,authenticated,user:authenticated?session.user:null,ready:authenticated&&supported&&!!session.sessionStamp&&sameUser&&!paused,authCookiePresent:!!session.authCookiePresent,sessionDataCookiePresent:!!session.sessionDataCookiePresent,sessionStamp:authenticated?(session.sessionStamp||''):'',sessionStampSupported:supported,syncPaused:paused,syncMessage:message};
    if(ai)ai.textContent=d.aiConfigured?'AI: configured on the server.':'AI: NOT configured. Add GROQ_API_KEY to the server .env. Typed tools still work.';
    if(neon)neon.textContent=!d.neonConfigured?'Storage: local mode. Add DATABASE_URL on the server for cloud sync.':cloudSyncSuppressed()?`Storage: ${cloudSuppressionMessage()}`:`Storage: ${session.authenticated?'Neon account sync is active.':'Neon database configured; sign in to enable per-account sync.'}`;
    if(account)account.textContent=!d.neonAuthConfigured?'Account: Neon sign-in is unavailable until the server auth settings are added.':d.neonAuthProjectConfigured===false?'Account: Neon Auth project config is missing for this branch. Re-enable Managed Better Auth in the Neon Console.':session.authenticated?`Account: signed in as ${session.user?.email||session.user?.name||'your Neon account'}.`:'Account: Neon sign-in is available; not signed in.';
    if(chip){chip.textContent=d.aiConfigured?'AI ready':'AI not configured';chip.classList.toggle('offline',!d.aiConfigured);chip.setAttribute('aria-label',d.aiConfigured?'AI is configured on the server':'AI is not configured on the server')}
    noteCloudSession();
    updateCloudUi();
    if(recovering&&cloudReadyForSession())await replayPendingCloudSnapshot();
  }catch(e){
    pauseCloudSync('Neon status is unavailable. Reload VOX data before saving again.',{keepPending:true});
    if(ai)ai.textContent='AI: status unavailable. Check that the VOX server is running.';
    if(neon)neon.textContent='Storage: status unavailable.';
    if(account)account.textContent='Account: status unavailable.';
    if(chip){chip.textContent='AI status unavailable';chip.classList.add('offline')}
  }
}
$('#statusRefresh').onclick=refreshStatus;
async function refreshMicStatus(){const el=$('#statusMic');if(!el)return;if(!navigator.mediaDevices?.getUserMedia){el.textContent='Microphone input: not available in this browser or context. Type instead.';return}if(!navigator.permissions?.query){el.textContent='Microphone input: support varies by browser; permission is requested only when you start voice input.';return}try{const s=await navigator.permissions.query({name:'microphone'});const label=()=>s.state==='granted'?'Microphone input: allowed by this browser.':s.state==='denied'?'Microphone input: blocked in browser settings. Type instead.':'Microphone input: not yet allowed; VOX will ask when you start voice input.';el.textContent=label();s.onchange=()=>{el.textContent=label()}}catch{el.textContent='Microphone input: permission state unknown. VOX will ask when you start voice input.'}}
function updateOffline(){const chip=$('#offlineChip'),el=$('#statusOffline'),online=navigator.onLine!==false;if(chip)chip.classList.toggle('hidden',online);if(el)el.textContent=online?'Connection: online. The app shell is cached for offline use; AI needs a connection.':'Connection: offline. Saved pages and local data still work; AI needs a connection.'}
window.addEventListener('online',updateOffline);window.addEventListener('offline',updateOffline);updateOffline();refreshMicStatus();refreshStatus();updateCloudUi();refreshCloud({pull:true,silent:true}).catch(()=>refreshStatus());

let installPrompt=null;
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;const btn=$('#installBtn');if(btn)btn.classList.remove('hidden')});
$('#installBtn').onclick=async()=>{if(!installPrompt){toast('Use your browser menu to install VOX.');return}installPrompt.prompt();await installPrompt.userChoice;installPrompt=null;$('#installBtn').classList.add('hidden')};
$('#installHelp').onclick=()=>toast('Open your browser menu and choose Install app or Add to Home Screen. Offline pages work after installation; AI still needs a connection and server key.');

if(location.hash.slice(1)in titles)go(location.hash.slice(1));
if('serviceWorker'in navigator&&location.protocol.startsWith('http'))window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}));
