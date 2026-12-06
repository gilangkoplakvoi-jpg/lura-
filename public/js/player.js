/* LURA - pemutar: dua mesin (audio langsung / YouTube embed), acak/ulangi, antrean & lirik */
let player=null,ready=false,queue=[],qi=-1;
let shuffle=false,repeat=0,hist=[],played=new Set(),errCount=0;
const lyrIdOf={};            // videoId -> id lirik (disimpan per lagu, bukan global)
let videoMode=false;
const isMobile=()=>matchMedia('(max-width:800px)').matches;
const bigThumb=u=>(u||'').replace(/=w\d+-h\d+/,'=w600-h600');
const setSub=txt=>$$('#npArtist,#fArtist').forEach(e=>e.textContent=txt);
const SRC_MODES=['auto','embed','aud'];
const SRC_LABEL={auto:'otomatis (mulai cepat via YouTube, lalu pindah ke audio langsung)',embed:'pemutar YouTube saja',aud:'audio langsung saja (mulai lebih lambat)'};
let caps={ytdlp:false},srcPref=(v=>SRC_MODES.includes(v)?v:'auto')(load_('lura_src2','auto'));
let engine=null,triedAud=false,triedYt=false,wantYt=false,audReady=false,audFailed=false;
const aud=$('#aud');aud.volume=.8;

api('capabilities').then(c=>{caps=c;paintSrc()}).catch(()=>{});

/* --- mesin YouTube (IFrame) --- */
const tag=document.createElement('script');tag.src='https://www.youtube.com/iframe_api';document.head.appendChild(tag);
window.onYouTubeIframeAPIReady=()=>{
  player=new YT.Player('yt',{width:'320',height:'180',playerVars:{playsinline:1,rel:0,controls:1},events:{
    onReady:()=>{ready=true;player.setVolume(+$('#vol').value);if(wantYt)playYt()},
    onStateChange:e=>{
      if(engine!=='yt')return;
      const playing=e.data===YT.PlayerState.PLAYING;
      if(playing){errCount=0;setLoading(false)}
      if(e.data===YT.PlayerState.ENDED)onEnded();
      setPlayIcon(playing);
    },
    onError:()=>{if(engine==='yt')playFail()}
  }});
};
function playYt(start){
  const t=queue[qi];if(!t)return;
  if(!ready){wantYt=true;return}
  wantYt=false;player.loadVideoById(start>0?{videoId:t.videoId,startSeconds:start}:t.videoId);
}

/* --- mesin audio langsung (lewat backend + yt-dlp) --- */
let loadTimer=null,loadStart=0,loadMsg='Memuat…';
function setLoading(v,msg){
  const t=queue[qi];
  $$('#pp,#fpp,#mpp').forEach(b=>b.classList.toggle('loading',v));
  clearInterval(loadTimer);
  if(!v){loadStart=0;if(t)setSub(t.artist);return}
  if(msg)loadMsg=msg;
  if(!loadStart)loadStart=Date.now();
  const paint=()=>{ // tampilkan tahap + detik berjalan supaya jelas apa yang ditunggu
    const s=Math.floor((Date.now()-loadStart)/1000);
    setSub(loadMsg+(s>=2?' '+s+' dtk':''));
    if(s===20)toast('Lama? Coba ganti sumber lewat ikon headphone, atau buka /api/diag');
  };
  paint();loadTimer=setInterval(paint,500);
}
function warm(id){ // siapkan audio lagu yang kemungkinan besar diputar (mis. lagu pertama di album)
  if(caps.ytdlp&&srcPref!=='embed'&&id)fetch('/api/prefetch/'+encodeURIComponent(id)).catch(()=>{});
}
let prefetchedFor=-1;
function prefetchNext(){ // siapkan lagu berikutnya di server supaya pindah lagu terasa instan
  if(!caps.ytdlp||srcPref==='embed'||shuffle)return;
  const n=queue[qi+1];if(n&&n.videoId)fetch('/api/prefetch/'+encodeURIComponent(n.videoId)).catch(()=>{});
}
aud.onplaying=()=>{
  if(engine!=='aud')return;
  errCount=0;lastAudErr='';setPlayIcon(true);setLoading(false);
  if(prefetchedFor!==qi){prefetchedFor=qi;prefetchNext()}
};
aud.onpause=()=>{if(engine==='aud')setPlayIcon(false)};
/* mode otomatis: audio sudah siap -> gantikan pemutar YouTube tanpa memutus lagu */
aud.oncanplay=()=>{audReady=true;handoff()};
function handoff(){
  if(engine!=='yt'||srcPref!=='auto'||!audReady||videoMode)return;
  const st=ready&&player.getPlayerState?player.getPlayerState():-1;
  const pos=(ready&&st===1&&player.getCurrentTime)?player.getCurrentTime():0;
  engine='aud';wantYt=false;
  if(ready){try{player.stopVideo()}catch(e){}}
  if(pos>.3){try{aud.currentTime=pos+.25}catch(e){}}
  if(st!==2)aud.play().catch(()=>{});else setPlayIcon(false);
  setLoading(false);
  prefetchNext();
}
aud.onended=()=>{if(engine==='aud')onEnded()};
let lastAudErr='';
/* ambil alasan gagalnya dari server (tanpa mengulang ekstraksi) supaya penyebabnya terlihat */
function reportAudioFail(id,quiet){
  return fetch('/api/why/'+encodeURIComponent(id)).then(r=>r.json()).then(d=>{
    lastAudErr=String(d.error||'tanpa pesan dari server').replace(/\s+/g,' ').slice(0,110);
    console.warn('LURA: audio langsung gagal ->',lastAudErr);
    if(!quiet)toast('Audio langsung gagal: '+lastAudErr);
  }).catch(()=>{});
}
aud.onerror=()=>{
  if(!aud.getAttribute('src'))return;
  const t=queue[qi];
  if(engine==='aud'){(t?reportAudioFail(t.videoId,true):Promise.resolve()).then(playFail)}
  else{audFailed=true;if(t)reportAudioFail(t.videoId,true)} // mode otomatis: YouTube tetap jalan, cukup dicatat
};

const setPlayIcon=p=>{$$('#pp,#fpp,#mpp').forEach(b=>b.innerHTML=ic(p?'pause':'play'));document.body.classList.toggle('playing',!!p)};
function startEngine(kind){
  const t=queue[qi];if(!t)return;
  if(videoMode)kind='embed'; // mode video: harus lewat pemutar YouTube
  setLoading(true,kind==='aud'&&caps.ytdlp?'Menyiapkan audio…':'Memuat…');audReady=false;audFailed=false;
  if(kind==='auto'&&caps.ytdlp){
    // mulai cepat lewat pemutar YouTube; audio disiapkan paralel lalu menggantikannya (handoff)
    triedAud=true;triedYt=true;engine='yt';
    aud.pause();aud.src='/api/audio/'+encodeURIComponent(t.videoId);aud.load();
    playYt();
  }else if(kind==='aud'&&caps.ytdlp){
    triedAud=true;engine='aud';wantYt=false;
    if(ready){try{player.stopVideo()}catch(e){}}
    aud.src='/api/audio/'+encodeURIComponent(t.videoId);
    aud.play().catch(()=>{});
  }else{
    triedYt=true;engine='yt';
    aud.pause();aud.removeAttribute('src');aud.load();
    playYt();
  }
}
/* gagal -> coba mesin satunya -> kalau sama-sama gagal, lewati lagu */
function playFail(){
  if(engine==='yt'&&srcPref==='auto'&&caps.ytdlp&&!audFailed){ // YouTube menolak -> pakai audio yang sedang disiapkan
    engine='aud';wantYt=false;setLoading(true,'Dibatasi YouTube, menyiapkan audio…');
    if(ready){try{player.stopVideo()}catch(e){}}
    aud.play().catch(()=>{});return;
  }
  if(engine==='aud'&&!triedYt)return startEngine('yt');
  if(engine==='yt'&&!triedAud&&caps.ytdlp)return startEngine('aud');
  const why=lastAudErr?' ('+lastAudErr+')':'';
  if(++errCount>2){ // jangan melompati seluruh playlist: berhenti dan tampilkan alasannya
    setLoading(false);setSub('Gagal diputar'+why);
    return toast('Beberapa lagu berturut-turut gagal'+why+'. Coba ganti sumber lewat ikon headphone.');
  }
  toast('Lagu tidak bisa diputar'+why+', dilewati');
  const n=pickNext(false);if(n>=0)go(n);
}
const isPlaying=()=>engine==='aud'?!aud.paused:(ready&&player.getPlayerState&&player.getPlayerState()===1);
function curTime(){return engine==='aud'?aud.currentTime:(ready&&player.getCurrentTime?player.getCurrentTime():0)}
function durTime(){const d=engine==='aud'?aud.duration:(ready&&player.getDuration?player.getDuration():0);return isFinite(d)?d:0}
function seekTo(s){if(engine==='aud')aud.currentTime=s;else if(ready)player.seekTo(s,true)}

function paintSrc(){
  const on=srcPref!=='embed'&&!!caps.ytdlp;
  const ttl='Sumber: '+SRC_LABEL[srcPref]+(caps.ytdlp?'':' (yt-dlp belum terpasang)');
  $$('#src,#fSrc').forEach(b=>{b.classList.toggle('on',on);b.title=ttl});
}
function cycleSrc(){
  if(!caps.ytdlp)return toast('yt-dlp belum terpasang di server, memakai pemutar YouTube');
  srcPref=SRC_MODES[(SRC_MODES.indexOf(srcPref)+1)%SRC_MODES.length];store('lura_src2',srcPref);paintSrc();
  toast('Sumber: '+SRC_LABEL[srcPref]+' · berlaku di lagu berikutnya');
}
$$('#src,#fSrc').forEach(b=>b.onclick=cycleSrc);

/* --- mode video: pindah ke pemutar YouTube di posisi yang sama --- */
function positionVideo(){
  const box=$('#ytbox'),r=$('#fArt').getBoundingClientRect();
  const w=Math.min(r.width,640),h=w*9/16;
  Object.assign(box.style,{position:'fixed',left:(r.left+(r.width-w)/2)+'px',top:(r.top+(r.height-h)/2)+'px',width:w+'px',height:h+'px',right:'auto',bottom:'auto',zIndex:45});
}
function setVideoMode(v){
  if(v&&qi<0)return toast('Putar lagu dulu');
  videoMode=v;
  if(v&&panelMode&&(panelMode==='l'||isMobile()))closePanel(); // video & lirik/antrean tidak boleh tumpang tindih
  $('#fModeA').classList.toggle('on',!v);$('#fModeV').classList.toggle('on',v);
  $('#bVid').classList.toggle('on',v);$('#full').classList.toggle('vid',v);
  const box=$('#ytbox');
  if(v){
    if(engine!=='yt'){
      const pos=engine==='aud'?(aud.currentTime||0):0;
      engine='yt';triedYt=true;aud.pause();setLoading(true,'Memuat video…');playYt(pos);
    }
    box.classList.remove('hide');
    if(document.body.classList.contains('full-open'))positionVideo();else box.removeAttribute('style');
  }else{
    box.classList.add('hide');box.removeAttribute('style');
  }
}

/* --- memuat lagu --- */
function load(){
  const t=queue[qi];if(!t)return;
  triedAud=false;triedYt=false;loadStart=0;
  document.body.classList.add('has-track');
  $('#npImg').style.backgroundImage=t.thumb?`url("${t.thumb}")`:'';
  const nm=$('#np .m');nm.classList.remove('swap');void nm.offsetWidth;nm.classList.add('swap');
  $('#npTitle').textContent=t.title;setSub(t.artist);
  $('#fTitle').textContent=t.title;
  const cv=t.thumb?`url("${bigThumb(t.thumb)}")`:'none';
  $('#fCover').style.backgroundImage=cv;$('#full').style.setProperty('--cv',cv);
  paintNext();
  document.title=t.title+' · LURA';
  if('mediaSession' in navigator){
    const ms=navigator.mediaSession;
    ms.metadata=new MediaMetadata({title:t.title,artist:t.artist,artwork:t.thumb?[{src:t.thumb}]:[]});
    ms.setActionHandler('nexttrack',next);ms.setActionHandler('previoustrack',prev);
    ms.setActionHandler('play',()=>$('#pp').click());ms.setActionHandler('pause',()=>$('#pp').click());
  }
  startEngine(srcPref);
  paintFav();paintRows();if(panelMode)openPanel(panelMode);
}
function paintNext(){
  const n=queue[qi+1];
  $('#fNext').textContent=shuffle?'Antrean (acak)':(n?'Berikutnya · '+n.title:'Antrean');
}
function go(i,push=true){if(push&&qi>=0)hist.push(qi);qi=i;load()}
function playList(list,i){
  const t=list[i];queue=list.filter(x=>x.videoId);qi=Math.max(0,queue.indexOf(t));
  hist=[];played=new Set();load();
  if(isMobile())openFull();
}
async function playRadio(t){ // 1 lagu + lanjutan otomatis (radio)
  queue=[t];qi=0;hist=[];played=new Set();load();
  if(isMobile())openFull();
  try{
    const w=await api('watch/'+t.videoId);
    if(queue[0]!==t)return;
    queue=[t,...(w.tracks||[]).filter(x=>x.videoId&&x.videoId!==t.videoId).map(x=>tr(x))];
    lyrIdOf[t.videoId]=w.lyrics||null; // untuk lagu ini saja, tidak menimpa lagu yang sedang diputar
    paintNext();
    if(audReady)prefetchNext();
    if(panelMode==='q')openPanel('q');
  }catch(e){}
}

/* --- urutan putar: acak & ulangi --- */
function pickNext(auto){
  if(!queue.length)return -1;
  if(shuffle&&queue.length>1){
    played.add(qi);
    let c=queue.map((_,i)=>i).filter(i=>!played.has(i));
    if(!c.length){
      if(auto&&repeat===0)return -1;
      played=new Set([qi]);c=queue.map((_,i)=>i).filter(i=>i!==qi);
    }
    return c[Math.floor(Math.random()*c.length)];
  }
  if(qi<queue.length-1)return qi+1;
  return repeat===2?0:-1;
}
function onEnded(){
  if(repeat===1){seekTo(0);engine==='aud'?aud.play():player.playVideo();return}
  const n=pickNext(true);if(n>=0)go(n);
}
function next(){const n=pickNext(false);if(n>=0)go(n);else toast('Ini lagu terakhir di antrean')}
function prev(){
  if(curTime()>4)return seekTo(0);
  if(hist.length)go(hist.pop(),false);else if(qi>0)go(qi-1,false);
}
function setShuffle(v){shuffle=v;played=new Set();$$('#shuf,#fShuf').forEach(b=>{b.classList.toggle('on',v);b.title='Acak: '+(v?'nyala':'mati')});paintNext()}
function setRepeat(v){
  repeat=v;
  $$('#rep,#fRep').forEach(b=>{b.classList.toggle('on',v>0);b.innerHTML=ic(v===1?'repeat1':'repeat');b.title='Ulangi: '+['mati','satu lagu','semua lagu'][v]});
}

/* --- kontrol --- */
function togglePlay(){
  if(qi<0)return;
  if(engine==='aud')return aud.paused?aud.play():aud.pause();
  if(!ready)return;
  isPlaying()?player.pauseVideo():player.playVideo();
}
function seekFromSlider(e){
  const d=durTime(),v=e.target.value;
  e.target.style.setProperty('--p',v/10+'%');
  if(d)seekTo(d*v/1000);
}
$$('#shuf,#fShuf').forEach(b=>b.onclick=()=>{setShuffle(!shuffle);toast('Acak '+(shuffle?'nyala':'mati'))});
$$('#rep,#fRep').forEach(b=>b.onclick=()=>{setRepeat((repeat+1)%3);toast('Ulangi: '+['mati','satu lagu','semua lagu'][repeat])});
$$('#pp,#fpp,#mpp').forEach(b=>b.onclick=e=>{e.stopPropagation();togglePlay()});
$$('#next,#fNextBtn').forEach(b=>b.onclick=next);
$$('#prev,#fPrev').forEach(b=>b.onclick=prev);
$('#vol').oninput=e=>{aud.volume=e.target.value/100;e.target.style.setProperty('--p',e.target.value+'%');if(ready)player.setVolume(+e.target.value)};
$('#prog').oninput=seekFromSlider;$('#fProg').oninput=seekFromSlider;
$$('#npFav,#fFav').forEach(b=>b.onclick=e=>{e.stopPropagation();toggleFav(queue[qi])});
$$('#npAdd,#fAdd').forEach(b=>b.onclick=e=>{e.stopPropagation();queue[qi]?pickPlaylist(queue[qi]):toast('Putar lagu dulu')});
$('#bVid').onclick=()=>setVideoMode(!videoMode);
$('#fModeA').onclick=()=>setVideoMode(false);
$('#fModeV').onclick=()=>setVideoMode(true);
addEventListener('keydown',e=>{if(e.code==='Space'&&!/INPUT|TEXTAREA|BUTTON/.test(e.target.tagName)){e.preventDefault();togglePlay()}});
setInterval(()=>{
  if(qi<0)return;
  const d=durTime(),c=curTime()||0,pct=d?c/d*100:0;
  $$('#cur,#fCur').forEach(e=>e.textContent=fmt(c));
  $$('#dur,#fDur').forEach(e=>e.textContent=fmt(d));
  ['#prog','#fProg'].forEach(id=>{
    const s=$(id);
    if(d&&document.activeElement!==s){s.value=pct*10;s.style.setProperty('--p',pct+'%')}
  });
  $('#mprog i').style.width=pct+'%';
},500);

/* --- panel: antrean & lirik (bergerak mengikuti lagu + terjemahan + sinkron manual) --- */
let panelMode=null,trOn=load_('lura_tr',true),offs=load_('lura_off',{});
const lyr={lines:null,texts:null,idx:-1,manual:0,track:null,tr:null,src:'',sync:false};
const panelHead=(title,extra='')=>`<div class="ph"><h2>${title}</h2><div class="phb">${extra}<button class="ib" data-close title="Tutup">${ic('x')}</button></div></div>`;
const picks=load_('lura_lpick',{});
const pickBtn=()=>`<button class="ib nf" data-lpick title="Ganti lirik / cari versi lain">${ic('swap')}</button>`;
const trBtn=()=>`<button class="ib nf ${trOn?'on':''}" data-tr title="Terjemahan ke Bahasa Indonesia">${ic('languages')}</button>`;
const durSecs=t=>(t&&t.dur||'').split(':').reduce((a,x)=>a*60+(+x||0),0);
const lyrOff=()=>+((lyr.track&&offs[lyr.track.videoId])||0);
const offLabel=()=>{const o=lyrOff();return (o<0?'−':o>0?'+':'')+(Math.abs(o)/1000).toFixed(1).replace('.',',')+'s'};
function paintPanelChips(){
  $$('#bQ,#fQ').forEach(b=>b.classList.toggle('on',panelMode==='q'));
  $$('#bLyr,#fLyr').forEach(b=>b.classList.toggle('on',panelMode==='l'));
  $('#full').classList.toggle('lyric',panelMode==='l');      // cover & judul disembunyikan, lirik mengisi ruangnya
  const p=$('#panel');                                         // lirik berhenti tepat di atas deretan tombol
  if(panelMode==='l'&&isMobile()&&document.body.classList.contains('full-open'))
    p.style.bottom=Math.round(innerHeight-$('.fchips').getBoundingClientRect().top+6)+'px';
  else p.style.bottom='';
}
function closePanel(){
  panelMode=null;lyr.lines=null;lyr.sync=false;
  const p=$('#panel');p.classList.remove('open','lyr','q');document.body.classList.remove('panel-open');
  paintPanelChips();
}
async function openPanel(mode){
  if(videoMode&&(mode==='l'||isMobile()))setVideoMode(false); // buka lirik -> video otomatis tertutup
  panelMode=mode;const p=$('#panel');p.classList.add('open');
  p.classList.toggle('lyr',mode==='l');p.classList.toggle('q',mode==='q');
  document.body.classList.add('panel-open');paintPanelChips();
  const t=queue[qi];lyr.lines=null;lyr.texts=null;lyr.idx=-1;lyr.tr=null;
  if(t&&t.thumb)p.style.setProperty('--cv',`url("${t.thumb}")`);
  if(mode==='q'){
    p.innerHTML=panelHead('Antrean')+'<div class="pbody">'+(queue.length?queue.map((x,i)=>`<div class="row ${i===qi?'cur':''}" data-q="${i}"><div class="t" style="background-image:url('${esc(x.thumb)}')"></div><div class="m"><b>${esc(x.title)}</b><small>${esc(x.artist)}</small></div><span></span><span class="d">${esc(x.dur)}</span></div>`).join(''):'<p class="msg">Antrean kosong</p>')+'</div>';
    const cur=p.querySelector('.row.cur');if(cur)cur.scrollIntoView({block:'center'});
    return;
  }
  p.innerHTML=panelHead('Lirik',pickBtn()+trBtn())+'<div class="pbody" id="pbody"><div class="msg">Memuat lirik…</div></div>';
  if(!t){$('#pbody').innerHTML='<div class="msg">Putar lagu dulu.</div>';return}
  const stale=()=>queue[qi]!==t||panelMode!=='l';
  const secs=durSecs(t);
  let data=null;
  const pk=picks[t.videoId];
  try{
    data=pk?await api(`lyr/pick?src=${pk.src}&id=${encodeURIComponent(pk.id)}`)
            :await api(`lyr/auto?vid=${encodeURIComponent(t.videoId)}&title=${encodeURIComponent(t.title||'')}&artist=${encodeURIComponent(t.artist||'')}&dur=${secs}&vtype=${encodeURIComponent(t.vtype||'')}`);
  }catch(e){}
  if(stale())return;
  showLyrics(data,t);
}
function showLyrics(data,t){
  const body=$('#pbody');if(!body)return;
  lyr.track=t;lyr.tr=null;lyr.src=(data&&data.source)||'';
  let texts=null,synced=false;
  if(data&&data.lines&&data.lines.length){lyr.lines=data.lines;texts=data.lines.map(l=>l.text);synced=true}
  else if(data&&data.lyrics){texts=String(data.lyrics).split('\n')}
  lyr.texts=texts;
  if(!texts){body.innerHTML='<div class="msg">Lirik tidak tersedia untuk lagu ini.</div>';return}
  const m=data.match&&data.match.title?' · Lirik dari: '+data.match.title+(data.match.artist?' – '+data.match.artist:''):'';
  const hint=data.approx?' · Versi ini berbeda dari rilisan asli, waktu bisa bergeser. Tekan ikon target lalu ketuk baris yang sedang dinyanyikan':' · Kurang pas? Atur − / + atau pakai ikon target';
  const note=(lyr.src?lyr.src:'')+m+(data.kind==='pick'?' (dipilih manual)':'')+(synced?hint:' · tanpa penanda waktu, tidak bisa bergerak otomatis')+(data.warn?' · mungkin bukan versi lagu ini':'');
  lyr.note=note;
  body.innerHTML=`<div class="lyr-lines ${synced?'':'plain'} ${trOn?'show-tl':''}" id="lyrLines">${texts.map((x,i)=>`<p class="ll ${synced?'':'pt'}" data-i="${i}"><span class="o">${esc(x)||'&nbsp;'}</span><span class="tl"></span></p>`).join('')}</div><small id="lyrNote">${esc(note)}</small>`;
  if(synced){
    const phb=document.querySelector('#panel .phb');
    if(phb&&!phb.querySelector('.offc'))phb.insertAdjacentHTML('afterbegin',`<button class="ib nf ${lyr.sync?'on':''}" data-lsync title="Sinkron cepat: ketuk baris yang sedang dinyanyikan">${ic('sync')}</button><div class="offc"><button class="ib nf" data-off="-500" title="Majukan lirik 0,5 detik">${ic('minus')}</button><button class="offv" data-off="0" title="Atur ulang">${offLabel()}</button><button class="ib nf" data-off="500" title="Tunda lirik 0,5 detik">${ic('plus')}</button></div>`);
    lyr.idx=-1;lyr.manual=0;lyr.sync=false;
    ['wheel','touchmove'].forEach(ev=>body.addEventListener(ev,()=>{lyr.manual=Date.now()+3500},{passive:true}));
    tickLyrics(true);
  }
  if(trOn)loadTranslation();
}
const langName=c=>{try{return new Intl.DisplayNames(['id'],{type:'language'}).of(c)||c}catch(e){return c}};
async function loadTranslation(){
  const t=lyr.track,texts=lyr.texts;if(!t||!texts)return;
  if(lyr.tr&&lyr.tr.vid===t.videoId)return applyTranslation();
  const note=$('#lyrNote');if(note)note.textContent='Menerjemahkan…';
  try{
    const r=await apiPost('translate',{lines:texts,target:'id'});
    if(lyr.track!==t||panelMode!=='l')return;
    lyr.tr={vid:t.videoId,data:r};applyTranslation();
  }catch(e){
    const n=$('#lyrNote');if(n)n.textContent=lyr.note||'';
    toast('Terjemahan gagal dimuat');
  }
}
function applyTranslation(){
  const r=lyr.tr&&lyr.tr.data,note=$('#lyrNote');if(!r||!note)return;
  if(!r.lines){note.textContent=(lyr.src?lyr.src+' · ':'')+'Lagu ini sudah berbahasa Indonesia';return}
  document.querySelectorAll('#lyrLines .ll').forEach((e,i)=>{
    const o=(lyr.texts[i]||'').trim(),x=(r.lines[i]||'').trim();
    e.querySelector('.tl').textContent=(x&&x.toLowerCase()!==o.toLowerCase())?x:'';
  });
  note.textContent=(lyr.src?lyr.src+' · ':'')+'Diterjemahkan dari '+langName(r.lang)+' (Google Translate)';
  tickLyrics(true);
}
function tickLyrics(force){
  if(panelMode!=='l'||!lyr.lines)return;
  const L=lyr.lines,ms=curTime()*1000+250-lyrOff();
  let i=-1;for(let k=0;k<L.length;k++){if(L[k].t<=ms)i=k;else break}
  if(i===lyr.idx&&!force)return;
  lyr.idx=i;
  const els=document.querySelectorAll('#lyrLines .ll');
  els.forEach((e,k)=>{e.classList.toggle('on',k===i);e.classList.toggle('past',k<i)});
  const body=$('#pbody');
  if(i>=0&&body&&els[i]&&Date.now()>lyr.manual){
    body.scrollTo({top:els[i].offsetTop-body.clientHeight/2+els[i].offsetHeight/2,behavior:'smooth'});
  }
}
setInterval(tickLyrics,150);
$$('#bQ,#fQ,#fMenu,#fNext').forEach(b=>b.onclick=()=>panelMode==='q'&&b.id!=='fNext'?closePanel():openPanel('q'));
$$('#bLyr,#fLyr').forEach(b=>b.onclick=()=>panelMode==='l'?closePanel():openPanel('l'));
$('#panel').onclick=e=>{
  if(e.target.closest('[data-close]'))return closePanel();
  const ob=e.target.closest('[data-off]');
  if(ob&&lyr.track){
    const id=lyr.track.videoId,d=+ob.dataset.off;
    offs[id]=d===0?0:Math.max(-120000,Math.min(120000,(offs[id]||0)+d));
    if(!offs[id])delete offs[id];
    store('lura_off',offs);
    const v=document.querySelector('#panel .offv');if(v)v.textContent=offLabel();
    return tickLyrics(true);
  }
  const tb=e.target.closest('[data-tr]');
  if(tb){
    trOn=!trOn;store('lura_tr',trOn);tb.classList.toggle('on',trOn);
    const box=$('#lyrLines');if(box)box.classList.toggle('show-tl',trOn);
    if(trOn&&lyr.texts&&!lyr.tr)loadTranslation();else tickLyrics(true);
    return toast('Terjemahan '+(trOn?'nyala':'mati'));
  }
  const r=e.target.closest('[data-q]');if(r)return go(+r.dataset.q);
  if(e.target.closest('[data-lpick]'))return openLyrPicker();
  const sb=e.target.closest('[data-lsync]');
  if(sb){
    lyr.sync=!lyr.sync;sb.classList.toggle('on',lyr.sync);
    const bx=$('#lyrLines');if(bx)bx.classList.toggle('syncing',lyr.sync);
    return toast(lyr.sync?'Ketuk baris lirik yang SEDANG dinyanyikan sekarang':'Mode sinkron mati');
  }
  const ll=e.target.closest('.ll');
  if(ll&&lyr.lines){
    const L=lyr.lines[+ll.dataset.i];
    if(lyr.sync&&lyr.track){ // selaraskan: baris yang diketuk dianggap sedang dinyanyikan saat ini
      const id=lyr.track.videoId;
      offs[id]=Math.max(-120000,Math.min(120000,Math.round(curTime()*1000+250-L.t)));
      if(!offs[id])delete offs[id];
      store('lura_off',offs);lyr.sync=false;
      const sb2=document.querySelector('#panel [data-lsync]');if(sb2)sb2.classList.remove('on');
      const bx=$('#lyrLines');if(bx)bx.classList.remove('syncing');
      const v=document.querySelector('#panel .offv');if(v)v.textContent=offLabel();
      toast('Lirik diselaraskan ('+offLabel()+')');
      lyr.manual=0;return tickLyrics(true);
    }
    seekTo((L.t+lyrOff())/1000);lyr.manual=0;tickLyrics(true); // lompat ke posisi lagu yang sesuai (memperhitungkan offset)
  }
};

/* --- pilih lirik lain secara manual (cari LRCLIB + lagu YouTube Music) --- */
function openLyrPicker(q0){
  const t=lyr.track||queue[qi];if(!t)return;
  let res=[];
  const secs=durSecs(t);
  const html=`<h3>Pilih lirik lain</h3>
    <div class="mrow"><input id="lpQ" maxlength="120" placeholder="Judul lagu / artis asli" value="${esc(q0??t.title)}"><button class="btn sm" data-lps="1">Cari</button></div>
    <div id="lpRes" style="max-height:46vh;overflow:auto"><p class="msg" style="padding:8px 0">Mencari…</p></div>
    <div class="mact">${picks[t.videoId]?'<button class="btn alt sm" data-lpreset="1">Kembali otomatis</button>':''}<button class="btn alt sm" data-m="no">Tutup</button></div>`;
  const search=async()=>{
    const box=$('#lpRes');if(!box)return;
    box.innerHTML='<p class="msg" style="padding:8px 0">Mencari…</p>';
    try{
      res=await api(`lyr/options?q=${encodeURIComponent($('#lpQ').value)}&dur=${secs}`);
      box.innerHTML=res.length?res.map((r,i)=>`<button class="pitem" data-lpi="${i}">${ic('lyrics')}<span>${esc(r.title)}${r.artist?' – '+esc(r.artist):''}</span><small>${r.dur?fmt(r.dur)+' · ':''}${r.src==='yt'?'YT Music':(r.synced?'berwaktu':'tanpa waktu')}</small></button>`).join(''):'<p class="msg" style="padding:8px 0">Tidak ada hasil. Coba kata kunci lain (mis. judul asli + nama penyanyi asli).</p>';
    }catch(e){box.innerHTML='<p class="msg" style="padding:8px 0">Pencarian gagal. Coba lagi.</p>'}
  };
  const reopen=()=>{closeModal();if(panelMode==='l')openPanel('l')};
  openModal(html,e=>{
    if(e.target.closest('[data-lps]'))return search();
    if(e.target.closest('[data-lpreset]')){delete picks[t.videoId];store('lura_lpick',picks);delete offs[t.videoId];store('lura_off',offs);toast('Kembali ke pencarian otomatis');return reopen()}
    const it=e.target.closest('[data-lpi]');
    if(it){
      const r=res[+it.dataset.lpi];if(!r)return;
      picks[t.videoId]={src:r.src,id:r.id};store('lura_lpick',picks);
      delete offs[t.videoId];store('lura_off',offs); // lirik baru, waktunya beda: mulai dari offset 0
      toast('Lirik dipilih');return reopen();
    }
    if(e.target.closest('[data-m]'))closeModal();
  });
  const inp=$('#lpQ');if(inp)inp.onkeydown=e=>{if(e.key==='Enter')search()};
  search();
}


/* --- latar belakang: pemutar YouTube embed sering dijeda browser saat layar mati / pindah aplikasi --- */
let wasPlaying=false;
const ytState=()=>(ready&&player&&player.getPlayerState)?player.getPlayerState():-1;
const isPlaying_=()=>engine==='aud'?!aud.paused:ytState()===1;
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){wasPlaying=isPlaying_();return}
  // kembali ke aplikasi: lanjutkan kalau tadi sedang main lalu dijeda browser
  if(wasPlaying&&!isPlaying_()){
    setTimeout(()=>{try{engine==='aud'?aud.play().catch(()=>{}):player.playVideo()}catch(e){}},300);
  }
});
/* saat tersembunyi dan YouTube terjeda sendiri (bukan oleh pengguna), coba lanjutkan */
setInterval(()=>{
  if(!document.hidden||!wasPlaying||engine!=='yt')return;
  if(ytState()===2){try{player.playVideo()}catch(e){}}
},1500);
if('mediaSession' in navigator){
  const ms=navigator.mediaSession;
  try{ms.setActionHandler('play',()=>{engine==='aud'?aud.play():player.playVideo();wasPlaying=true});
      ms.setActionHandler('pause',()=>{engine==='aud'?aud.pause():player.pauseVideo();wasPlaying=false})}catch(e){}
}
