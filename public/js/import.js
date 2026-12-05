/* LURA - impor playlist Spotify: CSV (Exportify) / tautan publik / daftar teks -> dicocokkan ke YouTube Music */
const imp={running:false};
const imSt=html=>{const el=$('#imStatus');if(el)el.innerHTML=html};

function parseCSV(text){
  text=text.replace(/^\uFEFF/,'');
  const first=text.split('\n')[0]||'';
  const delim=(first.match(/;/g)||[]).length>(first.match(/,/g)||[]).length?';':',';
  const rows=[];let row=[],cur='',q=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(q){if(c==='"'){if(text[i+1]==='"'){cur+='"';i++}else q=false}else cur+=c}
    else if(c==='"')q=true;
    else if(c===delim){row.push(cur);cur=''}
    else if(c==='\n'){row.push(cur);rows.push(row);row=[];cur=''}
    else if(c!=='\r')cur+=c;
  }
  if(cur!==''||row.length){row.push(cur);rows.push(row)}
  return rows.filter(r=>r.some(x=>x.trim()));
}
const toSecs=v=>{
  v=String(v||'').trim();if(!v)return 0;
  if(v.includes(':'))return v.split(':').reduce((a,x)=>a*60+(+x||0),0);
  const n=+v;return n>10000?Math.round(n/1000):n||0; // Exportify memakai milidetik
};
function tracksFromCSV(text){
  const rows=parseCSV(text);if(!rows.length)return[];
  const hdr=rows[0].map(h=>h.trim().toLowerCase());
  let ti=hdr.findIndex(h=>/^(track name|track title|title|name|song|judul|lagu)/.test(h));
  let ai=hdr.findIndex(h=>/artist|artis|penyanyi/.test(h)&&!/uri|album|\bid\b/.test(h));
  const di=hdr.findIndex(h=>/duration|durasi/.test(h));
  let body=rows.slice(1);
  if(ti<0){ti=0;ai=ai<0?1:ai;body=rows} // tanpa header: kolom 1 = judul, kolom 2 = artis
  return body.map(r=>({
    title:(r[ti]||'').trim(),
    artist:((r[ai]||'').split(/[;,]/)[0]||'').trim(),
    dur:di>=0?toSecs(r[di]):0
  })).filter(x=>x.title);
}
const tracksFromText=t=>t.split('\n').map(l=>l.trim()).filter(Boolean).map(l=>{
  const k=l.indexOf(' - ');
  return k>0?{title:l.slice(0,k).trim(),artist:l.slice(k+3).trim(),dur:0}:{title:l,artist:'',dur:0};
});

function openImport(){
  openModal(`<h3>Impor playlist Spotify</h3>
    <small>Cara paling andal: ekspor playlist ke CSV lewat <b>exportify.app</b>, lalu pilih file-nya di bawah.</small>
    <div class="imsec"><input id="imName" maxlength="60" placeholder="Nama playlist (boleh dikosongkan)"></div>
    <div class="imsec"><b>1. File CSV</b><input type="file" id="imFile" accept=".csv,text/csv,text/plain"></div>
    <div class="imsec"><b>2. Tautan playlist publik</b>
      <div class="mrow"><input id="imUrl" placeholder="https://open.spotify.com/playlist/…"><button class="btn sm" data-im="url">Ambil</button></div>
      <small>Cara tidak resmi, maksimal 100 lagu. Kalau gagal, pakai CSV.</small></div>
    <div class="imsec"><b>3. Tempel daftar</b>
      <textarea id="imText" rows="4" placeholder="Judul - Artis (satu lagu per baris)"></textarea>
      <div class="mact"><button class="btn sm" data-im="text">Impor daftar</button></div></div>
    <div id="imStatus"></div>`,e=>{
    const b=e.target.closest('[data-im]');if(!b)return;
    if(b.dataset.im==='url')importFromUrl();
    else if(b.dataset.im==='text')importFromText();
    else if(b.dataset.im==='open'){closeModal();location.hash='#/mypl/'+b.dataset.id}
  });
  $('#imFile').onchange=importFromFile;
}
async function importFromFile(e){
  const f=e.target.files[0];if(!f)return;
  const items=tracksFromCSV(await f.text());
  if(!items.length)return imSt('<p class="msg">Tidak ada lagu yang terbaca. Pastikan file punya kolom judul (Track Name) dan artis (Artist Name).</p>');
  runImport($('#imName').value.trim()||f.name.replace(/\.[^.]+$/,''),items);
}
function importFromText(){
  const items=tracksFromText($('#imText').value);
  if(!items.length)return toast('Tempel daftar lagu dulu');
  runImport($('#imName').value.trim()||'Playlist impor',items);
}
async function importFromUrl(){
  const url=$('#imUrl').value.trim();if(!url)return toast('Tempel tautan playlist dulu');
  imSt('<small>Mengambil daftar lagu dari Spotify…</small>');
  try{
    const r=await api('spotify?url='+encodeURIComponent(url));
    if(r.truncated)toast('Tautan hanya memuat 100 lagu pertama. Untuk playlist besar pakai CSV.');
    runImport($('#imName').value.trim()||r.name,r.tracks);
  }catch(e){imSt(`<p class="msg">${esc(e.message)}<br>Coba ekspor ke CSV lewat exportify.app lalu pilih file-nya di atas.</p>`)}
}

async function runImport(name,items){
  if(imp.running)return toast('Impor sedang berjalan');
  items=items.slice(0,500);imp.running=true;
  const lock=on=>document.querySelectorAll('#modal input,#modal textarea,#modal button[data-im]').forEach(x=>x.disabled=on);
  const found=[],missing=[];let done=0;lock(true);
  try{
    for(let i=0;i<items.length;i+=20){
      if(!$('#imStatus')){imp.running=false;return} // modal ditutup = batal
      const batch=items.slice(i,i+20);
      imSt(`<div class="bar"><i style="width:${Math.round(done/items.length*100)}%"></i></div><small>Mencocokkan ${done}/${items.length} lagu ke YouTube Music…</small>`);
      const r=await apiPost('match',{items:batch});
      r.results.forEach((x,k)=>{if(x.match)found.push(x.match);else missing.push(batch[k])});
      done+=batch.length;
    }
  }catch(e){imp.running=false;lock(false);return imSt(`<p class="msg">Gagal mencocokkan: ${esc(e.message)}</p>`)}
  imp.running=false;
  if(!$('#imStatus'))return;
  lock(false);
  const uniq=found.filter((t,i)=>found.findIndex(x=>x.videoId===t.videoId)===i);
  if(!uniq.length)return imSt('<p class="msg">Tidak ada lagu yang cocok di YouTube Music.</p>');
  const p=newPl(name,uniq);
  imSt(`<div class="bar"><i style="width:100%"></i></div><p><b>${uniq.length}</b> dari ${items.length} lagu masuk ke playlist “${esc(p.name)}”.</p>
    ${missing.length?`<details><summary>${missing.length} lagu tidak ditemukan</summary><small>${missing.slice(0,30).map(m=>esc(m.title+(m.artist?' - '+m.artist:''))).join('<br>')}${missing.length>30?'<br>…':''}</small></details>`:''}
    <div class="mact"><button class="btn sm" data-im="open" data-id="${p.id}">${ic('play')}Buka playlist</button></div>`);
  toast('Playlist "'+p.name+'" dibuat');
}
