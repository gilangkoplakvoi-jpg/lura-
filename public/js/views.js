/* LURA - tampilan: kartu, daftar lagu, rekomendasi, halaman, router */
/* ---------- render ---------- */
let viewTracks=[],viewTitle='',viewCtx=null,curPl=null,cardTracks=[];
function kindOf(o){
  if(o.videoId)return 'song';
  const rt=String(o.resultType||'').toLowerCase(),b=o.browseId||'';
  if(['album','single','ep'].includes(rt))return 'album';
  if(rt==='artist')return 'artist';
  if(rt==='playlist')return 'playlist';
  if(/^MPRE/.test(b))return 'album';
  if(/^UC/.test(b))return 'artist';
  if(o.playlistId||/^(VL|PL|RDCLAK|OLAK5)/.test(b))return 'playlist';
  return null;
}
function idOf(o,k){
  if(k==='song')return o.videoId;
  if(k==='playlist')return String(o.playlistId||o.browseId).replace(/^VL/,'');
  return o.browseId;
}
const subOf = o => artistOf(o)||o.subscribers||o.year||o.itemCount&&(o.itemCount+' lagu')||(typeof o.description==='string'?o.description:'')||'';
function card(o){
  const k=kindOf(o);if(!k)return '';
  const t=k==='song'?tr(o):null;
  if(t)cardTracks.push(t);
  return `<div class="card ${k==='artist'?'artist':''}" data-k="${k}" data-id="${esc(idOf(o,k))}" ${t?`data-ci="${cardTracks.length-1}"`:''}>
    <div class="img" style="background-image:url('${esc(thumbOf(o))}')">${t?`<span class="pl">${ic('play')}</span>`:''}</div><b>${esc(o.title||o.artist||o.name||'')}</b><small>${esc(subOf(o))}</small></div>`;
}
function ownCard(p){
  const th=p.tracks[0]&&p.tracks[0].thumb;
  return `<div class="card" data-k="mypl" data-id="${p.id}"><div class="img" style="${th?`background-image:url('${esc(th)}')`:''}">${th?'':ic('music')}</div><b>${esc(p.name)}</b><small>${p.tracks.length} lagu</small></div>`;
}
function rows(list,ctx=null){
  viewTracks=list;viewCtx=ctx;
  return list.map((t,i)=>`<div class="row" data-i="${i}" data-v="${esc(t.videoId)}"><div class="t" style="background-image:url('${esc(t.thumb)}')"></div><div class="m"><b>${esc(t.title)}</b><small>${esc(t.artist)}</small></div><div class="acts"><button class="ib fav" data-act="fav" data-i="${i}" data-v="${esc(t.videoId)}" title="Favorit">${ic('heart')}</button><button class="ib" data-act="add" data-i="${i}" title="Tambah ke playlist">${ic('plus')}</button>${ctx&&ctx.pl?`<button class="ib" data-act="rm" data-i="${i}" title="Hapus dari playlist">${ic('trash')}</button>`:''}</div><span class="d">${esc(t.dur)}</span></div>`).join('');
}
function paintRows(){const c=queue[qi];document.querySelectorAll('.row[data-v]').forEach(r=>r.classList.toggle('cur',!!c&&r.dataset.v===c.videoId))}
const main=$('#main');
main.onclick=e=>{
  if(e.target.closest('[data-back]'))return goBack();
  const ib=e.target.closest('.ib[data-act]');
  if(ib){
    e.stopPropagation();const i=+ib.dataset.i,t=viewTracks[i];
    if(ib.dataset.act==='fav')return toggleFav(t);
    if(ib.dataset.act==='add')return pickPlaylist(t);
    if(ib.dataset.act==='rm'){const p=pls.find(x=>x.id===viewCtx.pl);if(p){p.tracks.splice(i,1);savePl();viewMyPl(p.id)}return}
  }
  const r=e.target.closest('.row[data-i]');
  if(r)return playList(viewTracks,+r.dataset.i);
  const c=e.target.closest('.card');
  if(c){
    const k=c.dataset.k,id=c.dataset.id;
    if(k==='song')return playRadio(cardTracks[+c.dataset.ci]);
    if(k==='favview'){location.hash='#/fav';return}
    location.hash=`#/${k}/${encodeURIComponent(id)}`;return;
  }
  const pa=e.target.closest('[data-play]');
  if(pa){
    if(!viewTracks.length)return toast('Tidak ada lagu untuk diputar');
    if(pa.dataset.play==='shuffle'){setShuffle(true);return playList(viewTracks,Math.floor(Math.random()*viewTracks.length))}
    return playList(viewTracks,0);
  }
  const a2=e.target.closest('[data-act2]');
  if(a2){
    const p=pls.find(x=>x.id===curPl);
    if(a2.dataset.act2==='save'){const n=newPl(viewTitle,viewTracks);toast('Disimpan sebagai playlist "'+n.name+'"')}
    if(a2.dataset.act2==='rename'&&p)askName('Ubah nama playlist',p.name,n=>{p.name=n.trim()||p.name;savePl();viewMyPl(p.id)});
    if(a2.dataset.act2==='del'&&p)confirmBox('Hapus playlist "'+p.name+'"?',()=>{pls=pls.filter(x=>x.id!==p.id);savePl();location.hash='#/library'});
    return;
  }
  const tab=e.target.closest('.chip[data-f]');
  if(tab)return doSearch($('#q').value,tab.dataset.f);
  if(e.target.closest('#impSp'))return openImport();
  if(e.target.closest('#newPl'))askName('Playlist baru','',n=>{const p=newPl(n);location.hash='#/mypl/'+p.id});
};

function setNav(n){document.querySelectorAll('nav a').forEach(a=>a.classList.toggle('on',a.id==='n-'+n))}
const skeleton=(n=6)=>`<div class="sk-grid">${'<div class="sk"></div>'.repeat(n)}</div>`;
const backBtn=()=>`<button class="back" data-back type="button" aria-label="Kembali">${ic('back')}<span>Kembali</span></button>`;
function goBack(){if(typeof navIdx!=='undefined'&&navIdx>0)history.back();else location.hash='#/home'}
const loading=()=>{main.innerHTML=backBtn()+skeleton(8)};
const fail=e=>{main.innerHTML=backBtn()+`<p class="msg">Gagal memuat: ${esc(e.message||e)}</p>`};
function shelves(sections){
  return sections.map(s=>{const cs=(s.contents||[]).map(card).join('');return cs?`<h2>${esc(s.title)}</h2><div class="shelf">${cs}</div>`:''}).join('');
}

/* ---------- rekomendasi playlist ---------- */
function seedsList(){
  const c={};
  [...favs,...pls.flatMap(p=>p.tracks)].forEach(t=>{const a=(t.artist||'').split(',')[0].trim();if(a)c[a]=(c[a]||0)+1});
  return Object.entries(c).sort((a,b)=>b[1]-a[1]).slice(0,3).map(x=>x[0]);
}
async function loadRecs(el){
  const seeds=seedsList();
  el.innerHTML=`<h2 class="rh">${ic('compass')}Rekomendasi playlist</h2><p class="cap">${seeds.length?'Berdasarkan favorit dan playlist Anda':'Pilihan LURA untuk memulai. Tambahkan favorit agar rekomendasi makin pas.'}</p><div class="msg" style="padding:8px 0">${skeleton(6)}</div>`;
  try{
    const r=await api('recommend?seeds='+encodeURIComponent(seeds.join('|')));
    if(!el.isConnected)return;
    el.querySelector('.msg').outerHTML=shelves(r.sections)||'<p class="msg">Belum ada rekomendasi.</p>';
  }catch(e){if(el.isConnected)el.querySelector('.msg').textContent='Gagal memuat rekomendasi.'}
}

/* ---------- views ---------- */
async function viewHome(){
  setNav('home');cardTracks=[];
  main.innerHTML='<div id="recs"></div><div id="homeSecs">${skeleton(8)}</div>';
  loadRecs($('#recs'));
  try{
    const h=await api('home');const el=$('#homeSecs');if(!el)return;
    el.innerHTML=shelves(h.sections)||'<p class="msg">Tidak ada konten.</p>';
  }catch(e){const el=$('#homeSecs');if(el)el.innerHTML=`<p class="msg">Gagal memuat: ${esc(e.message)}</p>`}
}
let curFilter='';
function searchShell(){
  setNav('search');
  main.innerHTML=`<div class="search">${ic('search')}<input id="q" placeholder="Cari lagu, artis, album…" autocomplete="off"><div id="sug" hidden></div></div><div class="tabs">${[['','Semua'],['songs','Lagu'],['videos','Video'],['albums','Album'],['artists','Artis'],['playlists','Playlist']].map(([f,l])=>`<button class="chip ${f===curFilter?'on':''}" data-f="${f}">${l}</button>`).join('')}</div><div id="res"></div>`;
  const q=$('#q');let to;
  q.addEventListener('input',()=>{clearTimeout(to);to=setTimeout(async()=>{
    const v=q.value.trim();if(!v){$('#sug').hidden=true;return}
    try{const s=await api('suggest?q='+encodeURIComponent(v));$('#sug').innerHTML=s.slice(0,6).map(x=>`<div>${esc(x)}</div>`).join('');$('#sug').hidden=!s.length}catch(e){}
  },250)});
  q.addEventListener('keydown',e=>{if(e.key==='Enter'){$('#sug').hidden=true;location.hash='#/search/'+encodeURIComponent(q.value.trim())}});
  $('#sug').onclick=e=>{if(e.target.tagName==='DIV'){q.value=e.target.textContent;$('#sug').hidden=true;location.hash='#/search/'+encodeURIComponent(q.value)}};
}
async function doSearch(q,f=''){
  q=(q||'').trim();if(!q)return;curFilter=f;
  document.querySelectorAll('.chip').forEach(c=>c.classList.toggle('on',c.dataset.f===f));
  const res=$('#res');res.innerHTML='<p class="msg">Mencari…</p>';cardTracks=[];
  try{
    const r=await api(`search?q=${encodeURIComponent(q)}&filter=${f}`);
    const songs=r.filter(x=>x.videoId);
    const others=r.filter(x=>!x.videoId&&kindOf(x));
    res.innerHTML=(songs.length?`<h2>Lagu & video</h2>${rows(songs.map(x=>tr(x)))}`:'')+(others.length?`<h2>Album, artis & playlist</h2><div class="grid">${others.map(card).join('')}</div>`:'')||'<p class="msg">Tidak ada hasil.</p>';
    paintFav();paintRows();
  }catch(e){res.innerHTML=`<p class="msg">Gagal: ${esc(e.message)}</p>`}
}
function viewFav(){
  setNav('fav');viewTitle='Favorit';curPl=null;
  main.innerHTML=favs.length?`<div class="head"><h2>Favorit</h2></div><button class="btn" data-play="all">${ic('play')}Putar semua</button><button class="btn alt" data-play="shuffle">${ic('shuffle')}Acak</button><div style="margin-top:14px">${rows(favs)}</div>`:'<p class="msg">Belum ada favorit. Tekan ikon hati pada lagu.</p>';
  if(!favs.length)viewTracks=[];
  paintFav();paintRows();
}
function viewLibrary(){
  setNav('lib');cardTracks=[];
  main.innerHTML=`<div class="head"><h2>Playlist saya</h2><div class="hbtn"><button class="btn alt sm" id="impSp">${ic('import')}Impor Spotify</button><button class="btn sm" id="newPl">${ic('plus')}Playlist baru</button></div></div>
    <div class="grid"><div class="card" data-k="favview"><div class="img" style="background:linear-gradient(135deg,var(--accent),#ff6fa8);color:#fff">${ic('heart')}</div><b>Favorit</b><small>${favs.length} lagu</small></div>${pls.map(ownCard).join('')}</div>
    ${pls.length?'':'<p class="msg">Belum ada playlist buatan Anda. Buat baru, impor dari Spotify, atau simpan playlist/album dari hasil pencarian dan rekomendasi.</p>'}
    ${typeof accNote==='function'?accNote():''}
    <div id="recs" style="margin-top:30px"></div>`;
  loadRecs($('#recs'));
}
function hero(o,sub,cls='',extra=''){
  const th=thumbOf(o);
  return `<div class="hero ${cls}"><div class="img" style="${th?`background-image:url('${esc(th)}')`:''}">${th?'':ic('music')}</div><div><h1>${esc(o.title||o.name)}</h1><div>${sub}</div><button class="btn" data-play="all">${ic('play')}Putar</button><button class="btn alt" data-play="shuffle">${ic('shuffle')}Acak</button>${extra}</div></div>`;
}
const saveBtn=`<button class="btn alt" data-act2="save">${ic('bookmark')}Simpan ke LURA</button>`;
function viewMyPl(id){
  const p=pls.find(x=>x.id===id);
  if(!p){main.innerHTML=backBtn()+'<p class="msg">Playlist tidak ditemukan.</p>';viewTracks=[];return}
  setNav('lib');cardTracks=[];curPl=id;viewTitle=p.name;viewTracks=p.tracks;
  const extra=`<button class="btn alt" data-act2="rename">${ic('edit')}Ubah nama</button><button class="btn alt" data-act2="del">${ic('trash')}Hapus</button>`;
  main.innerHTML=backBtn()+hero({title:p.name,thumbnails:p.tracks[0]&&p.tracks[0].thumb?[{url:p.tracks[0].thumb}]:[]},`<small>Playlist · ${p.tracks.length} lagu</small>`,'',extra)
    +(p.tracks.length?rows(p.tracks,{pl:id}):'<p class="msg">Playlist masih kosong. Tekan ikon + pada lagu mana pun untuk menambahkannya ke sini.</p>');
  paintFav();paintRows();
}
async function viewAlbum(id){
  setNav('');loading();cardTracks=[];curPl=null;
  try{
    const a=await api('album/'+id);const fb=thumbOf(a);
    const list=(a.tracks||[]).map(t=>tr(t,fb));viewTitle=a.title;
    main.innerHTML=backBtn()+hero(a,`<small>${esc(artistOf(a))} · ${esc(a.year||'')} · ${esc(a.trackCount||list.length)} lagu</small>`,'',saveBtn)+rows(list);
    warm(list[0]&&list[0].videoId);
    paintFav();paintRows();
  }catch(e){fail(e)}
}
async function viewPlaylist(id){
  setNav('');loading();cardTracks=[];curPl=null;
  try{
    const p=await api('playlist/'+id);
    const list=(p.tracks||[]).map(t=>tr(t));viewTitle=p.title;
    main.innerHTML=backBtn()+hero(p,`<small>${esc(artistOf(p)||'')} · ${list.length} lagu</small>`,'',saveBtn)+rows(list);
    warm(list[0]&&list[0].videoId);
    paintFav();paintRows();
  }catch(e){fail(e)}
}
async function viewArtist(id){
  setNav('');loading();cardTracks=[];curPl=null;
  try{
    const a=await api('artist/'+id);
    const songs=((a.songs||{}).results||[]).map(t=>tr(t));
    const shelf=(k,title)=>{const rs=((a[k]||{}).results||[]);return rs.length?`<h2>${title}</h2><div class="shelf">${rs.map(card).join('')}</div>`:''};
    viewTitle=a.name;
    main.innerHTML=backBtn()+hero({title:a.name,thumbnails:a.thumbnails},`<small>${esc(a.subscribers?a.subscribers+' pelanggan':'')}</small>`,'artist')
      +(a.description?`<p class="desc">${esc(a.description.slice(0,400))}${a.description.length>400?'…':''}</p>`:'')
      +(songs.length?`<h2>Lagu populer</h2>${rows(songs)}`:'')
      +shelf('albums','Album')+shelf('singles','Single & EP')+shelf('related','Artis serupa');
    if(!songs.length)viewTracks=[];
    paintFav();paintRows();
  }catch(e){fail(e)}
}

/* ---------- router ---------- */
function route(){
  const [,view,arg]=location.hash.split('/');
  const a=arg?decodeURIComponent(arg):'';
  viewTracks=[];
  if(view==='search'){searchShell();if(a){$('#q').value=a;doSearch(a,curFilter)}return}
  if(view==='album')return viewAlbum(a);
  if(view==='artist')return viewArtist(a);
  if(view==='playlist')return viewPlaylist(a);
  if(view==='mypl')return viewMyPl(a);
  if(view==='library')return viewLibrary();
  if(view==='fav')return viewFav();
  if(view==='account')return viewAccount();
  viewHome();
}
