/* LURA - layar pembuka: berjalan sendiri, bisa dilewati dengan ketukan */
(function(){
  const el=document.getElementById('splash');
  let resolve;window.splashDone=new Promise(r=>resolve=r);
  if(!el){resolve();return}
  const reduce=matchMedia('(prefers-reduced-motion:reduce)').matches;
  let done=false;
  function finish(){
    if(done)return;done=true;
    el.classList.add('out');
    document.body.classList.remove('splashing');
    setTimeout(()=>{el.remove();resolve()},reduce?0:600);
  }
  el.addEventListener('click',finish);
  addEventListener('keydown',e=>{if(!done&&(e.key==='Escape'||e.key==='Enter'||e.key===' '))finish()});
  setTimeout(finish,reduce?700:2700);
})();
