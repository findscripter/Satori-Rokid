"use strict";
const $ = (id) => document.getElementById(id);
const player = $("player");
const cache = new Map();
const gtCache = new Map();
let index, track, videoInfo, currentKey = "", chosen = null, pageSize = 60, loadTicket = 0, gtEvents = [], jevGTRecords = [];
let groundTruth = null;
let refreshing = false;
const conditionNames={"jev-updated":"Jev · 后台更新","dp-updated":"DP · 后台更新"};
let pendingSeek=null, resumeAfterLoad=false, lastPresentedAt=0, lastRecoveryAt=-Infinity, recoveryBusy=false, programmaticSeek=false;
const videoMessage=(text)=>{if($("videoStatus"))$("videoStatus").textContent=text;};
function videoSource(){return $("quality").value==="4k"?videoInfo.src4k:videoInfo.src;}
async function loadGroundTruth(video){
  if(gtCache.has(video)) return gtCache.get(video);
  try{
    const response=await fetch("data/gt-"+video+".json",{cache:"no-store"});
    if(!response.ok) throw new Error("GT unavailable");
    const data=await response.json();
    gtCache.set(video,data);return data;
  }catch(e){gtCache.set(video,null);return null;}
}
function loadVideo(time=0, resume=false, recovering=false){
  const source=videoSource();
  pendingSeek=Math.max(0,Math.min(videoInfo.duration-.02,time));
  resumeAfterLoad=resume;
  recoveryBusy=true;
  lastPresentedAt=performance.now();
  player.pause();
  // Release the old decoder before rebuilding it, even when reloading the same 4K file.
  player.removeAttribute("src");player.load();
  player.src=source;player.load();
  videoMessage(recovering?"正在重新加载画面，保留播放位置…":"正在加载视频画面…");
}
function recoverVideo(){
  if(!videoInfo)return;
  lastRecoveryAt=performance.now();
  loadVideo(pendingSeek??player.currentTime,!player.paused,true);
}
if(typeof player.requestVideoFrameCallback==="function"){
  const presented=()=>{lastPresentedAt=performance.now();player.requestVideoFrameCallback(presented);};
  player.requestVideoFrameCallback(presented);
  let observedTime=0;
  setInterval(()=>{
    const now=performance.now(), rect=player.getBoundingClientRect();
    const visible=document.visibilityState==="visible"&&rect.bottom>0&&rect.top<innerHeight;
    if(visible&&!player.paused&&!player.seeking&&player.readyState>=2&&!recoveryBusy&&
       player.currentTime>observedTime+.1&&now-lastPresentedAt>5000&&now-lastRecoveryAt>30000)recoverVideo();
    observedTime=player.currentTime;
  },2000);
}
const labels = {
  wait:"继续观察", remind:"模拟发出提醒", needs_context:"反馈指导缺口", stale:"旧结果已作废", pending:"交付决定尚未归档",
  ready:"现在可做", done:"已在做 / 已过时", not_now:"时机未到", unknown:"证据不足",
  covered:"指导可覆盖", gap:"指导有缺口", quiet:"保持安静", prep:"准备", cook:"烹饪", finish:"收尾",
  keep:"保留指导", replace:"替换指导", periodic:"定时更新", small_model_feedback:"执行模型反馈触发",
  no_current_opportunity:"当前没有选中提醒", visible_opportunity:"可见条件成立，进入模拟交付",
  outside_guidance:"记录候选外情况", not_supported_now:"选择与当前条件或阶段不符",
  already_reminded:"同一机会已提醒，避免重复", cooldown:"仍在提醒间隔内",
  out_of_order:"旧时点未采纳", model_error:"模型调用失败",
  timely:"两位评审认为及时", late:"两位评审认为来晚", mismatch:"两位评审认为与现场不符",
  unclear:"两位评审认为证据不足", disagree:"两位评审有分歧"
};
const label = (v) => labels[v] ?? v ?? "—";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const clock = (v, decimal = false) => {
  if (!Number.isFinite(v)) return "—";
  const units = decimal ? Math.round(Math.max(v, 0) * 10) : Math.floor(Math.max(v, 0));
  const perMinute = decimal ? 600 : 60;
  const mins = Math.floor(units / perMinute);
  const secs = (units % perMinute) / (decimal ? 10 : 1);
  return String(mins).padStart(2,"0") + ":" + (decimal ? secs.toFixed(1).padStart(4,"0") : String(Math.floor(secs)).padStart(2,"0"));
};
const seconds = (v) => Number.isFinite(v) ? v.toFixed(2) + " 秒" : "—";
const json = (v) => esc(JSON.stringify(v, null, 2));
const eventKey = (e) => e.kind + "-" + e.index;
function latest(items, time, field="at") {
  let low=0, high=items.length;
  while (low<high) {
    const middle=(low+high)>>>1;
    if (items[middle][field]<=time) low=middle+1;
    else high=middle;
  }
  return low ? items[low-1] : null;
}
function guideFor(version) {
  return track.versions.find((r)=>r.version===version) ?? {guide:track.initialGuide,reviewNote:""};
}
function staleReason(item){
  const causes=[];
  if(item.staleFrame){
    const limit=track.settings.freshness_s??4;
    causes.push(Number.isFinite(item.age)&&item.age>limit?"最新画面至回执 "+seconds(item.age)+"，超过 "+limit+" 秒有效期":"采集状态已重置，原请求画面已作废");
  }
  if(item.staleGuidance){
    const current=item.currentVersionAtDecision;
    causes.push("请求期间指导版本已更新：输入使用 v"+item.version+(Number.isInteger(current)?"，交付判断时已是 v"+current:"")+"，旧版判断未交付");
  }
  return causes.join("；")||"该结果已作废，未进入交付";
}
function staleLabel(item){
  return item.staleGuidance?(item.staleFrame?"画面与指导均作废":"指导版本已更新"):
    Number.isFinite(item.age)&&item.age>(track.settings.freshness_s??4)?"画面已超过有效期":"采集状态已重置";
}
function details(title, html, open=false) {
  return '<details'+(open?' open':'')+'><summary>'+esc(title)+'</summary>'+html+'</details>';
}
function guideHTML(guide) {
  if (!guide) return '<p class="empty">这条记录没有可用的指导正文。</p>';
  return '<p>'+esc(guide.overview)+'</p><p class="muted">'+esc(guide.limitations)+'</p>'+
    (guide.opportunities??[]).map((op)=>'<div class="rule"><h4>'+esc(op.id)+'</h4><p class="hint">'+esc(op.hint)+
      '</p><p>触发迹象　'+esc(op.watch)+'</p><p>失效迹象　'+esc(op.expires)+'</p></div>').join("");
}
function updateDiff(up) {
  if (!up.applied) return '<p>该结果已归档但未应用，执行模型继续使用此前有效指导。</p>';
  if (!up.oldGuide || !up.guide) return "";
  const old = new Map(up.oldGuide.opportunities.map((o)=>[o.id,o]));
  const next = new Map(up.guide.opportunities.map((o)=>[o.id,o]));
  const added = [...next].filter(([id,o])=>!old.has(id)||JSON.stringify(o)!==JSON.stringify(old.get(id))).map(([,o])=>o.hint);
  const removed = [...old].filter(([id])=>!next.has(id)).map(([,o])=>o.hint);
  if (!added.length && !removed.length) return '<p>候选规则沿用，核查意见作为后续执行模型的参考。</p>';
  const list=(name,arr)=>arr.length?'<h3>'+name+'</h3><ul>'+arr.map(s=>'<li>'+esc(s)+'</li>').join("")+'</ul>':"";
  return list("新增或改写的提示",added)+list("移除的提示",removed);
}
function eventText(e) {
  if (e.kind==="update") {
    const u=track.updates[e.index];
    return {title:u.ok ? label(u.action)+(u.applied?"":" · 未应用") : "后台更新失败",
      content:u.reason || (u.http?"HTTP "+u.http:"")+ (u.error ? " · "+u.error:""),
      type:u.ok?"update":"error"};
  }
  const o=track.observations[e.index], d=o.decision;
  const selected=o.answers?.select?.choice;
  const candidate=guideFor(o.version).guide.opportunities?.find(p=>p.id===selected)?.hint;
  return {title:o.stale ? staleLabel(o) : !o.ok ? track.watcher+" 请求失败" : label(d?.action??(o.pendingDecision?"pending":"wait")),
    content:d?.message || (o.stale?staleReason(o)+(candidate?"；原始选中："+candidate:""):!o.ok?o.error:label(d?.reason??"no_current_opportunity")),type:e.category};
}
function renderList() {
  if (!track) return;
  const filter=$("filter").value, search=$("search").value.trim().toLowerCase();
  const events=track.events.filter((e)=>{
    const t=eventText(e);
    const hit=filter==="key" ? e.kind==="update"||["remind","needs_context","error"].includes(e.category) :
      filter==="observation" ? e.kind==="observation" :
      filter==="update" ? e.kind==="update" :
      filter==="error" ? t.type==="error" : filter==="stale"?e.category==="stale":e.category==="remind";
    return hit && (!search || (t.title+" "+t.content).toLowerCase().includes(search));
  });
  $("eventCount").textContent=events.length+" 条记录";
  const visible=events.slice(0,pageSize), chunks=new Map();
  for (const e of visible) {
    const start=Math.floor(e.at/300)*300;
    if (!chunks.has(start)) chunks.set(start,[]);
    chunks.get(start).push(e);
  }
  $("eventList").innerHTML=[...chunks.entries()].map(([start,items])=>{
    const end=Math.min(start+300,videoInfo.duration);
    const buttons=items.map((e)=>{
      const v=eventText(e), id=eventKey(e);
      return '<button class="event-row '+esc(v.type)+(id===currentKey?" active":"")+'" data-event="'+id+'">'+
        '<span class="event-meta"><b>'+esc(v.title)+'</b><time>'+clock(e.at,true)+(e.at>videoInfo.duration?" · 片尾后":"")+'</time></span>'+
        '<span class="event-content">'+esc(v.content)+'</span></button>';
    }).join("");
    return '<section class="event-chunk" data-chunk-start="'+start+'"><div class="chunk-heading"><strong>'+clock(start,true)+'–'+clock(end,true)+'</strong><span>'+items.length+' 条</span></div>'+buttons+'</section>';
  }).join("") || '<p class="empty">当前筛选没有记录。</p>';
  $("loadMore").hidden=events.length<=pageSize;
}
function showInitial() {
  $("follow").checked=false;
  chosen={kind:"initial",index:0};
  currentKey="initial";
  $("inspectKind").textContent="视频开始前 · 大模型准备";
  $("inspectTitle").textContent="启动指导 v0";
  const p=track.initialPrompt;
  $("inspectBody").innerHTML='<div class="data-body" style="padding-top:20px"><p>后台模型 '+esc(track.initialPrompt.receipt.model)+
    ' · 用户目标 “'+esc(track.goal)+'”</p>'+guideHTML(track.initialGuide)+
    details("实际发送的大模型 Prompt",'<h3>System</h3><pre>'+esc(p.system)+'</pre><h3>User</h3><pre>'+esc(p.user)+'</pre>')+
    details("生成参数与服务回执",'<pre>'+json({parameters:p.parameters,receipt:p.receipt})+'</pre>')+'</div>';
  renderList();
}
function renderInspection(e) {
  if (!track) return;
  currentKey=eventKey(e);
  $("inspectKind").textContent=e.kind==="update"?"大模型后台更新":track.watcher+" 观察与交付决定";
  const isUpdate=e.kind==="update", item=isUpdate?track.updates[e.index]:track.observations[e.index];
  let d={};
  $("inspectTitle").textContent=clock(e.at,true)+" · "+eventText(e).title;
  const inputAt=isUpdate?item.inputAt:item.tick;
  let content="";
  if (isUpdate) {
    content='<p><span class="tag '+(!item.ok?"bad":"")+'">'+esc(item.ok?label(item.action):"HTTP "+(item.http??"错误"))+
      '</span><span class="tag neutral">'+esc(label(item.trigger))+'</span></p>'+
      '<p>请求 '+clock(item.requestAt,true)+'　回执记录 '+clock(item.at,true)+'　API 耗时 '+seconds(item.latency)+'</p>'+
      '<p>指导 v'+esc(item.baseVersion)+'　'+(item.ok?(item.applied?'已应用为 v'+esc(item.newVersion):'结果归档，未应用'):'原指导继续使用')+'</p>'+
      '<div class="feedback '+(!item.ok?"error-text":"")+'">'+esc(item.reason || "服务未返回有效指导。")+'</div>'+
      (item.ok?updateDiff(item):"")+
      details("小模型这次反馈了什么",'<pre>'+json(item.feedback)+'</pre>')+
      details("更新后的完整指导",guideHTML(item.guide))+
      details("这次实际发送给大模型的 Prompt",'<h3>System</h3><pre>'+esc(item.systemPrompt||"该失败记录未保留提示正文")+'</pre><h3>User</h3><pre>'+esc(item.userText||"该失败记录未保留输入正文")+'</pre>')+
      details("原始回执数据",'<pre>'+json(item)+'</pre>');
  } else {
    d=item.decision??{};
    const gv=guideFor(item.version), guide=gv.guide;
    const phases=new Map((guide.phases??[]).map(p=>[p.id,p.name]));
    const ops=new Map((guide.opportunities??[]).map(p=>[p.id,p]));
    const answerRows=Object.entries(item.answers??{}).filter(([k])=>k.startsWith("op_")).map(([k,a])=>{
      const op=ops.get(k.slice(3));
      const prob=a.probabilities?.[a.choice];
      return '<tr><td>'+esc(op?.hint ?? k.slice(3))+'</td><td>'+esc(label(a.choice))+'</td><td>'+
        (Number.isFinite(prob)?Math.round(prob*100)+"%":"未提供")+'</td></tr>';
    }).join("");
    content='<p><span class="tag '+(item.stale?"bad":"")+'">'+esc(item.stale?"已作废":label(d.action??"wait"))+
      '</span><span class="tag neutral">指导 v'+esc(item.version)+'</span></p>'+
      '<p>画面 '+clock(item.tick,true)+'　返回 '+clock(item.at,true)+'　API '+seconds(item.latency)+'</p>'+
      '<p>最新帧至结果可用 '+seconds(item.age)+'　原始阶段 '+esc(phases.get(item.answers?.phase?.choice)||label(item.answers?.phase?.choice))+'</p>'+
      '<div class="feedback"><strong>'+esc(item.stale?staleReason(item):d.message||(item.pendingDecision?label("pending"):label(d.reason))||"没有可交付的提醒")+'</strong></div>'+
      '<div class="feedback raw-choice">模型原始选择：'+esc(item.answers?.select?.choice==="quiet"?"保持安静":ops.get(item.answers?.select?.choice)?.hint||item.answers?.select?.choice||"无有效选择")+
      (item.stale?'<br>原始选择仍保留供诊断；是否作废与它选中了哪一句分别记录。':!item.ok?'<br>请求失败或格式无效：'+esc(item.error||"未知错误"):"")+'</div>'+
      '<h3>这次检查了哪些机会</h3><table><thead><tr><th>候选提示</th><th>'+esc(track.watcher)+' 判断</th><th title="Jev 服务返回的选项概率，未经独立校准；DP不提供概率">该选项概率</th></tr></thead><tbody>'+answerRows+'</tbody></table>';
    if (item.review) {
      const review=item.review;
      content+=details("对应交付时刻的 AI 盲评",
        '<p><span class="tag '+(review.consensus==="timely"?"":"bad")+'">'+esc(label(review.consensus))+'</span></p>'+
        '<p>评审 A　'+esc(review.basisA)+'</p><p>评审 B　'+esc(review.basisB)+'</p>'+
        '<a href="'+esc(review.image)+'" target="_blank" rel="noreferrer">查看盲评收到的三帧原图 ↗</a>',true);
    }
    content+=details("执行模型收到的近期观察与已提醒内容",item.inputContext?'<pre>'+json(item.inputContext)+'</pre>':
      '<p>可在相关大模型更新的反馈记录中查看当时保存的近期状态。</p>')+
      details("当时的指导与问题",guideHTML(guide)+'<h3>大模型最近核查意见</h3><p>'+esc(gv.reviewNote||"暂无")+
        '</p><pre>'+json(gv.questions??{})+'</pre>')+
      details("本次实际输入与 Prompt",(track.watcherSystem?'<h3>System</h3><pre>'+esc(track.watcherSystem)+'</pre>':"")+
        '<h3>State</h3><pre>'+json(item.requestState)+'</pre><h3>Questions</h3><pre>'+json(gv.questions??{})+'</pre><h3>Parameters</h3><pre>'+json(item.parameters)+'</pre>')+
      details("本次原始选择与回执",'<pre>'+json(item)+'</pre>');
  }
  const frameSrc='frame/'+encodeURIComponent(track.video)+'/'+Math.floor(inputAt)+'.jpg';
  const frameMeta='<p>实际输入画面 · '+clock(inputAt,true)+'<br>左上、右上、左下、右下按时间由早到晚。</p><p>各格实际时间　'+(item.framePts??[]).map(t=>t===null?"空格":clock(t,true)).join(" / ")+'</p>';
  const activeGT=gtEvents.filter(g=>Number.isFinite(g.start_s)&&Number.isFinite(g.end_s)&&e.at>=g.start_s&&e.at<=g.end_s);
  const gtObservation=item.review?item:latest(track.observations.filter(o=>o.review&&o.at<=e.at),e.at);
  const gt=gtObservation?.review;
  const jevGT=jevGTRecords.length?(jevGTRecords.find(r=>r.tick===item.tick)||latest(jevGTRecords,e.at,"pts")):null;
  const gtName={quiet:"保持安静",handle:"调整锅柄",mix:"打散蛋液",shell:"捞碎蛋壳",finger_clear:"切配收指尖",check:"检查熟度",burner:"关闭炉火",veg_scorch:"处理配菜焦糊"};
  let gtBlock;
  if(jevGT){
    gtBlock='<div class="gt-card gt-per-tick"><div class="gt-card-head"><b>GPT-6.3 GT 逐点参考</b><span>t='+clock(jevGT.pts??e.at,true)+'</span></div><strong>'+esc(jevGT.verdict||"已评审")+'</strong><p>参考选择：'+esc(gtName[jevGT.ref]||jevGT.ref||"保持安静")+' · '+esc(jevGT.why||jevGT.evidence||"")+'</p><small>对应 Jev tick '+esc(jevGT.tick)+' · GPT-6.3 模型评审</small></div>';
  }else if(activeGT.length){
    gtBlock='<div class="gt-card"><div class="gt-card-head"><b>GPT-6.3 GT 事件窗口</b><span>当前时间窗</span></div>'+activeGT.map(g=>'<div class="gt-item"><strong>'+esc(g.title||g.op_id||g.gt_id)+'</strong><p>'+esc(g.evidence||("有效窗口 "+g.start_s+"–"+g.end_s+" 秒"))+'</p><small>'+esc(g.gt_id||g.op_id||"")+" · "+g.start_s+"–"+g.end_s+" 秒</small></div>").join('')+'<small>双评模型参考，不是人工终审。</small></div>';
  }else if(gt){
    gtBlock='<div class="gt-card"><div class="gt-card-head"><b>GPT-6.3 GT 盲评</b><span>'+clock(gtObservation.at,true)+'</span></div><strong>'+esc(label(gt.consensus))+'</strong><p>'+esc(gt.basisA||gt.basisB||"双评依据已保存")+'</p><small>双评模型参考，不是人工终审。</small></div>';
  }else{
    gtBlock='<div class="gt-card empty"><div class="gt-card-head"><b>GPT-6.3 GT 参考</b><span>当前时刻</span></div><strong>暂无逐点评审</strong><p>该时间点没有对应的 GT 逐点回执或事件窗口。</p><small>缺少评审不代表模型判断错误。</small></div>';
  }
  let imageBlock='<div class="image-evidence"><img src="'+frameSrc+'" alt="本轮输入模型的四帧拼图" loading="lazy">'+frameMeta+gtBlock+'</div>';
  $("inspectBody").innerHTML='<div class="inspect-grid">'+imageBlock+'<div class="data-body">'+content+'</div></div>';
  document.querySelectorAll(".event-row.active").forEach(el=>el.classList.remove("active"));
  const active=$("eventList").querySelector('[data-event="'+currentKey+'"]');
  if (active) active.classList.add("active");
}
function renderTimeline() {
  $("timeline").querySelectorAll(".marker").forEach(el=>el.remove());
  track.events.forEach((e)=>{
    const error=eventText(e).type==="error";
    if (e.category!=="remind" && !error && !(e.kind==="update"&&track.updates[e.index].action==="replace"&&track.updates[e.index].applied)) return;
    if (e.at>videoInfo.duration) return;
    const button=document.createElement("button");
    button.className="marker "+(e.category==="remind"?"remind":error?"error":"");
    button.style.left=100*e.at/videoInfo.duration+"%";
    button.title=clock(e.at,true)+" "+eventText(e).title;
    button.setAttribute("aria-label",button.title);
    button.addEventListener("click",(ev)=>{ev.stopPropagation();choose(e,true);});
    $("timeline").append(button);
  });
}
function choose(e, seek=false) {
  $("follow").checked=false;
  chosen=e;
  renderInspection(e);
  if (seek) {player.pause();seekTo(e.at);}
}
function seekTo(t) {
  const v=Math.max(0,Math.min(videoInfo.duration-.02,t));
  programmaticSeek=true;
  if (player.readyState) player.currentTime=v;
  else pendingSeek=v;
  $("clock").textContent=clock(v);
  $("playhead").style.left=100*v/videoInfo.duration+"%";
}
function renderPanelFeedback(obs,time) {
  const gt=obs?.review;
  const gtLabel={timely:"仍适用",obsolete:"已过时",unclear:"证据不足",disagree:"评审不一致"};
  $("panelFeedbackTime").textContent=obs?"t="+clock(obs.tick,true):"—";
  $("panelGtStatus").textContent=gt?(gtLabel[gt.consensus]||gt.consensus):"未到达评审时刻";
  $("panelGtDetail").textContent=gt?("双评 "+(gt.labelA===gt.labelB?"一致":"分歧")+" · "+(gt.basisA||gt.basisB||"已记录参考判定")):"选择时间线记录后显示参考判定";
  $("panelModelLabel").textContent=(track?.watcher||"执行模型")+" 回执";
  $("panelModelStatus").textContent=obs?(obs.stale?"已作废":!obs.ok?"请求失败":label(obs.decision?.action??(obs.pendingDecision?"pending":"wait"))):"尚未返回";
  $("panelModelDetail").textContent=obs?("v"+obs.version+" · API "+seconds(obs.latency)+(obs.decision?.reason?" · "+label(obs.decision.reason):"")):"—";
  const event=latest(track?.events||[],time), ev=event?eventText(event):null;
  $("panelDeliveryStatus").textContent=ev?(ev.title||"已有记录"):"等待过滤";
  $("panelDeliveryDetail").textContent=ev?(ev.content||"当前时间线已有记录"):"时效、阶段、版本、重复和冷却";
}
function updateFlow() {
  if (!track) return;
  const time=player.currentTime||0;
  $("clock").textContent=clock(time);$("playhead").style.left=100*time/videoInfo.duration+"%";
  const obs=latest(track.observations,time);
  const version=latest(track.versions,time);
  const inFlight=track.updates.find(u=>u.requestAt<=time&&u.at>time);
  $("frameState").textContent=obs?clock(obs.tick,true):"尚未收到第一轮结果";
  $("jevState").textContent=obs?(obs.stale?staleLabel(obs):!obs.ok?"模型请求失败":label(obs.decision?.action??(obs.pendingDecision?"pending":"wait"))):"尚未返回";
  $("jevAge").textContent=obs?"API "+seconds(obs.latency)+" · v"+obs.version:"";
  $("guideState").textContent=inFlight?"正在后台核查现场":"当前指导 v"+(version?.version??0);
  $("guidePhase").textContent=inFlight?"已等待 "+seconds(time-inFlight.requestAt)+" · "+label(inFlight.trigger):
    track.stats.updated?"后台独立更新，执行模型持续判断":"全程沿用初始指导，无后台更新";
  for (const [from,to] of [["frameState","panelFrameState"],["jevState","panelWatcherState"],["jevAge","panelWatcherAge"],["guideState","panelGuideState"],["guidePhase","panelGuidePhase"]]) {
    const source=$(from), target=$(to);
    if (source && target) target.textContent=source.textContent;
  }
  renderPanelFeedback(obs,time);
  const processCurrent=$("processCurrent"), processDetail=$("processCurrentDetail");
  if (processCurrent && processDetail) {
    if (inFlight) {
      processCurrent.textContent="GPT 正在核查现场并更新指导";
      processDetail.textContent="当前时间段不会把未返回的后台结果当成已生效版本";
    } else if (obs && obs.decision?.action==="remind") {
      processCurrent.textContent="执行模型选中提醒，进入交付过滤";
      processDetail.textContent="继续检查时效、阶段、版本、重复和冷却";
    } else if (obs) {
      processCurrent.textContent="Jev / DP 已完成当前判断";
      processDetail.textContent="当前结果为 "+label(obs.decision?.action??(obs.pendingDecision?"pending":"wait"));
    } else {
      processCurrent.textContent="持续观测，等待第一轮执行模型回执";
      processDetail.textContent="选择时间线记录可查看对应输入画面和模型结果";
    }
  }
  const chunkStart=Math.floor(time/300)*300;
  document.querySelectorAll(".event-chunk").forEach((chunk)=>chunk.classList.toggle("current",Number(chunk.dataset.chunkStart)===chunkStart));
  const hint=latest(track.observations.filter(o=>o.decision?.action==="remind"),time);
  const show=hint&&time-hint.at<8;
  $("hintToast").hidden=!show;
  if(show){$("toastLabel").textContent=clock(hint.at,true)+" · 模拟发出的提醒";$("toastText").textContent=hint.decision.message;}
  const beyond=!track.stats.complete&&time>Math.max(track.stats.last_tick_s??0,track.events.at(-1)?.at??0)+2;
  if(beyond){
    $("jevState").textContent="等待该时刻的实验记录";
    $("jevAge").textContent="当前导出到 "+clock(track.stats.last_tick_s??0);
    $("guideState").textContent="等待后续记录";
    $("guidePhase").textContent="视频可回看，尚未产生的结果不推断。";
  }
  if ($("follow").checked) {
    if(beyond){
      if(currentKey!=="pending-time"){
        currentKey="pending-time";chosen=null;
        $("inspectKind").textContent="此播放时刻尚无实验记录";
        $("inspectTitle").textContent="等待实验推进，或查看已有记录";
        $("inspectBody").innerHTML='<p class="empty">尚未生成结果不代表模型选择了沉默。点击“最新记录”查看已收到的回执。</p>';
      }
      return;
    }
    const obsIndex=track.observations.indexOf(obs);
    const observationEvent=obs&&obsIndex>=0?{kind:"observation",index:obsIndex,at:obs.at,category:obs.stale?"stale":obs.ok?(obs.decision?.action??"wait"):"error"}:null;
    if (observationEvent&&eventKey(observationEvent)!==currentKey) {chosen=observationEvent;renderInspection(observationEvent);}
    else if (!observationEvent) {
      const e=latest(track.events,time);
      if (e&&eventKey(e)!==currentKey) {chosen=e;renderInspection(e);}
    }
    else if (!observationEvent && currentKey!=="waiting") {
      currentKey="waiting";chosen=null;$("inspectKind").textContent="等待第一轮回执";
      $("inspectTitle").textContent="播放到模型返回时，查看实际判断";
      $("inspectBody").innerHTML='<p class="empty">也可以点击右侧记录或时间线直接跳转。</p>';
    }
  }
}
async function loadTrack(time=0, resetVideo=true, keepSelection=false) {
  const ticket=++loadTicket;
  const desc=index.tracks.find(t=>t.model===$("model").value&&t.video===$("sequence").value);
  if (!desc) return;
  const followBefore=$("follow").checked;
  const selectedBefore=chosen;
  $("status").textContent="正在载入完整记录…";
  if(!keepSelection)player.pause();
  try {
    const cacheKey=desc.id+":"+(desc.exportHash||desc.sourceHash);
    if (!cache.has(cacheKey)) {
      const response=await fetch(desc.file,{cache:"no-store"});if(!response.ok) throw new Error("数据读取失败 "+response.status);
      cache.set(cacheKey,await response.json());
      for (const key of cache.keys()) if(key.startsWith(desc.id+":")&&key!==cacheKey)cache.delete(key);
    }
    if(ticket!==loadTicket) return;
    track=cache.get(cacheKey);
    groundTruth=await loadGroundTruth(track.video);
    gtEvents=Array.isArray(groundTruth?.events)?groundTruth.events:[];
    jevGTRecords=Array.isArray(groundTruth?.jev_records)?groundTruth.jev_records:[];
    videoInfo=index.videos.find(v=>v.id===track.video);
    const s=track.stats;
    $("countFrames").textContent=s.sample_count.toLocaleString()+" / "+s.expected_samples.toLocaleString();
    $("countJev").textContent=s.watcher.requests.toLocaleString();
    $("countHints").textContent=s.decisions.remind;
    $("countUpdates").textContent=s.guide.success+" / "+s.guide.errors;
    $("status").textContent=s.complete?"本组已完整运行":s.status+" · 已记录到 "+clock(s.last_tick_s??0);
    $("watcherLabel").textContent=track.watcher+" 实时判断";
    $("duration").textContent=" / "+clock(Math.round(videoInfo.duration));
    $("download").href=desc.file;
    $("download").download=desc.id+"-full-flow.json";
    if(!keepSelection){currentKey="";chosen=null;pageSize=60;}
    renderFunnel();renderComparison();
    $("firstHint").disabled=!track.events.some(e=>e.category==="remind");
    $("firstError").disabled=!track.events.some(e=>e.category==="error");
    $("lastResult").disabled=!track.events.length;
    renderList();renderTimeline();
    if(resetVideo) {
      loadVideo(time);
    }
    if(!keepSelection){seekTo(time);$("follow").checked=true;}
    else {$("follow").checked=followBefore;chosen=selectedBefore;}
    updateFlow();
  } catch(e) {$("status").textContent=e.message;console.error(e);}
}
$("eventList").addEventListener("click",(ev)=>{
  const button=ev.target.closest("[data-event]");if(!button)return;
  const [kind,i]=button.dataset.event.split("-");
  const e=track.events.find(e=>e.kind===kind&&e.index===Number(i));if(e)choose(e,true);
});
$("timeline").addEventListener("click",(ev)=>{
  const bounds=$("timeline").getBoundingClientRect();
  $("follow").checked=true;
  seekTo((ev.clientX-bounds.left)/bounds.width*videoInfo.duration);
});
$("model").addEventListener("change",()=>loadTrack(player.currentTime,false));
$("sequence").addEventListener("change",()=>loadTrack(0,true));
$("quality").addEventListener("change",()=>{
  const time=pendingSeek??player.currentTime, resume=!player.paused;
  loadVideo(time,resume);
});
$("speed").addEventListener("change",()=>{player.playbackRate=Number($("speed").value);});
player.addEventListener("loadedmetadata",()=>{
  player.playbackRate=Number($("speed").value);
  if(pendingSeek!==null){const target=pendingSeek;pendingSeek=null;player.currentTime=target;}
});
player.addEventListener("loadeddata",()=>{
  recoveryBusy=false;
  videoMessage(($("quality").value==="4k"?"4K 原时序":"快速预览")+" · 已就绪");
  if(resumeAfterLoad){resumeAfterLoad=false;player.play().catch(()=>videoMessage("画面已加载，请点击视频播放键。"));}
});
player.addEventListener("waiting",()=>videoMessage("正在缓冲…"));
player.addEventListener("playing",()=>{
  $("follow").checked=true;currentKey="";updateFlow();
  videoMessage(($("quality").value==="4k"?"4K 原时序":"快速预览")+" · 播放中");
});
$("repairVideo")?.addEventListener("click",recoverVideo);
player.addEventListener("timeupdate",()=>{
  if(!player.paused&&!$("follow").checked){$("follow").checked=true;currentKey="";}
  updateFlow();
});
player.addEventListener("seeking",()=>{if(!programmaticSeek){ $("follow").checked=true; }});
player.addEventListener("seeked",()=>{if(!programmaticSeek){ $("follow").checked=true; } programmaticSeek=false; updateFlow();});
player.addEventListener("error",()=>{recoveryBusy=false;videoMessage("视频加载失败，请重新加载画面或切换快速预览。");});
$("filter").addEventListener("change",()=>{pageSize=60;renderList();});
$("search").addEventListener("input",()=>{pageSize=60;renderList();});
$("loadMore").addEventListener("click",()=>{pageSize+=60;renderList();});
$("initial").addEventListener("click",showInitial);
$("follow").addEventListener("change",()=>{currentKey="";updateFlow();});
$("resumeFollow").addEventListener("click",()=>{$("follow").checked=true;currentKey="";updateFlow();});
$("firstHint").addEventListener("click",()=>{const e=track?.events.find(e=>e.category==="remind");if(e)choose(e,true);});
$("firstError").addEventListener("click",()=>{const e=track?.events.find(e=>e.category==="error");if(e)choose(e,true);});
$("lastResult").addEventListener("click",()=>{const e=track?.events.at(-1);if(e)choose(e,true);});
$("comparisonBody").addEventListener("click",async(ev)=>{const b=ev.target.closest("[data-condition]");if(!b)return;$("model").value=b.dataset.condition;await loadTrack(player.currentTime,false);});
$("refresh").addEventListener("click",()=>refreshIndex());

function renderComparison(){
  if(!index)return;
  const visibleTracks=index.tracks.filter(t=>Object.hasOwn(conditionNames,t.condition));
  $("overallProgress").textContent="完整录像 "+visibleTracks.filter(t=>t.stats.complete).length+" / "+visibleTracks.length;
  $("comparisonBody").innerHTML=Object.entries(conditionNames).map(([key,name])=>{
    const rows=index.tracks.filter(t=>t.condition===key).map(t=>t.stats);
    const sum=(fn)=>rows.reduce((n,r)=>n+fn(r),0);
    const n=sum(r=>r.sample_count),expected=sum(r=>r.expected_samples),complete=sum(r=>Number(r.complete));
    return '<tr class="'+(track?.condition===key?'selected':'')+'"><td><button data-condition="'+key+'">'+name+'</button></td><td>'+complete+' / 2</td><td>'+n.toLocaleString()+' / '+expected.toLocaleString()+
      '<div class="progress-mini"><i style="width:'+(100*n/expected)+'%"></i></div></td><td>'+sum(r=>r.watcher.requests).toLocaleString()+'</td><td>'+sum(r=>r.funnel.valid_and_ontime).toLocaleString()+
      '</td><td>'+sum(r=>r.funnel.raw_select_nonquiet_all)+'</td><td>'+sum(r=>r.decisions.remind)+'</td><td>'+sum(r=>r.guide.applied)+' / '+sum(r=>r.guide.errors)+'</td></tr>';
  }).join("");
}

function renderFunnel(){
  const f=track.stats.funnel;
  const steps=[["模型回执",f.api_responses,"记录到的请求结果，包含失败"],["结构有效",f.valid_choices,"所有必答字段和选项可被程序读取"],["4秒内有效",f.valid_and_ontime,"最新输入帧到回复可用不超过4秒"],["按时选中建议",f.raw_select_nonquiet_ontime,"按时回复中选了一句建议，而非安静"],["阶段/状态支持",f.ontime_phase_status_supported,"模型同时认为阶段吻合且建议现在可做"],["指导版本有效",f.current_supported_candidates,"通过版本与时序检查，尚未检查重复/冷却"],["模拟交付",f.delivered,"通过重复与10秒冷却检查后准备发出"]];
  $("funnel").innerHTML=steps.map(([label,value,note])=>'<div class="funnel-step" title="'+esc(note)+'"><span>'+label+'</span><strong>'+value.toLocaleString()+'</strong></div>').join("");
  $("funnelNote").textContent="每个数字都是次数，不是准确率。原始选中建议 "+f.raw_select_nonquiet_all+" 次，其中画面超时 "+f.raw_select_nonquiet_stale+" 次；阶段/状态支持后，版本变化作废 "+f.supported_but_guidance_version_discarded+" 次、去重抑制 "+f.duplicate_suppressed+" 次、冷却抑制 "+f.cooldown_suppressed+" 次。窗口被新帧替换 "+track.stats.watcher.superseded_windows+" 次。";
}
async function refreshIndex(){
  if(refreshing)return;
  refreshing=true;
  try{
    const response=await fetch("data/index.json",{cache:"no-store"});if(!response.ok)throw new Error("实验数据读取失败");
    const updated=await response.json();
    const old=index?.tracks.find(t=>t.id===track?.id);
    index=updated;renderComparison();
    const next=index.tracks.find(t=>t.id===track?.id);
    if(!track)await loadTrack();
    else if(next&&(next.exportHash||next.sourceHash)!==(old?.exportHash||old?.sourceHash))await loadTrack(player.currentTime,false,true);
    $("refreshNote").textContent="";$("refreshNote").hidden=true;
  }catch(e){$("refreshNote").textContent="刷新暂未完成："+e.message;$("refreshNote").hidden=false;console.error(e);}
  finally{refreshing=false;}
}
(async()=>{
  try {
    await refreshIndex();setInterval(refreshIndex,15000);
  } catch(e) {$("status").textContent=e.message;console.error(e);}
})();
