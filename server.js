const http=require('http'),fs=require('fs'),crypto=require('crypto'),{WebSocketServer}=require('ws');
const DB=__dirname+'/users.json';
let users={};try{users=JSON.parse(fs.readFileSync(DB))}catch{}
const save=()=>fs.writeFile(DB,JSON.stringify(users),()=>{});
const hash=(p,s)=>crypto.scryptSync(p,s,32).toString('hex');
function make(email,pass,name){const salt=crypto.randomBytes(8).toString('hex');
  users[email]={name,salt,hash:hash(pass,salt),friends:users[email]?.friends||[]};save()}
const {EMAIL_DONO,SENHA_DONO,NOME_DONO='Parisi'}=process.env;
if(EMAIL_DONO&&SENHA_DONO)make(EMAIL_DONO.trim().toLowerCase(),SENHA_DONO,NOME_DONO);

const tokens=new Map(),online=new Map(),rooms=new Map(),guestUsers=new Map(),oauthStates=new Map(),googleCodes=new Map();
const googleCallbackUrl=()=>process.env.GOOGLE_CALLBACK_URL||
  ((process.env.RENDER_EXTERNAL_URL||'https://run-away-2-neai.onrender.com').replace(/\/$/,'')+'/auth/google/callback');
const oauthCookie='rw2_google_state';
function cookieValue(header,name){
  const entry=String(header||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));
  return entry?decodeURIComponent(entry.slice(name.length+1)):'';
}
function oauthError(r,code){
  r.writeHead(302,{Location:'/?auth_error='+encodeURIComponent(code),
    'Set-Cookie':oauthCookie+'=; Path=/auth/google/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
    'Cache-Control':'no-store'}).end();
}
async function completeGoogleLogin(req,res,url){
  const state=url.searchParams.get('state')||'',cookie=cookieValue(req.headers.cookie,oauthCookie);
  const expires=oauthStates.get(state);
  oauthStates.delete(state);
  if(!state||state!==cookie||!expires||expires<Date.now())return oauthError(res,'google_failed');
  if(url.searchParams.has('error'))return oauthError(res,'google_denied');
  if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET)return oauthError(res,'google_not_configured');
  try{
    const tokenResponse=await fetch('https://oauth2.googleapis.com/token',{
      method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({code:url.searchParams.get('code')||'',client_id:process.env.GOOGLE_CLIENT_ID,
        client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:googleCallbackUrl(),grant_type:'authorization_code'})
    });
    if(!tokenResponse.ok)throw new Error('Google token exchange failed: '+tokenResponse.status);
    const tokenData=await tokenResponse.json();
    const profileResponse=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{
      headers:{Authorization:'Bearer '+tokenData.access_token}
    });
    if(!profileResponse.ok)throw new Error('Google profile request failed: '+profileResponse.status);
    const profile=await profileResponse.json();
    if(!profile.sub||!profile.email||profile.email_verified!==true)throw new Error('Google account email is not verified');
    const email=String(profile.email).trim().toLowerCase();
    let accountEmail=email,user=users[email];
    const linked=Object.entries(users).find(([,candidate])=>candidate.googleId===profile.sub);
    if(linked){accountEmail=linked[0];user=linked[1]}
    if(user?.googleId&&user.googleId!==profile.sub)return oauthError(res,'google_failed');
    if(!user){
      let base=String(profile.name||email.split('@')[0]).replace(/[^\p{L}\p{N} _-]/gu,'').trim().slice(0,16);
      if(base.length<3)base='Google'+crypto.randomBytes(2).toString('hex');
      let name=base,index=1;
      while(byName(name)){const suffix=String(index++);name=base.slice(0,16-suffix.length)+suffix}
      user={name,friends:[],googleId:profile.sub};
      users[email]=user;save();
    }else if(!user.googleId){user.googleId=profile.sub;save()}
    const code=crypto.randomBytes(24).toString('hex');
    googleCodes.set(code,{email:accountEmail,expiresAt:Date.now()+60000});
    res.writeHead(302,{Location:'/?google_code='+encodeURIComponent(code),
      'Set-Cookie':oauthCookie+'=; Path=/auth/google/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
      'Cache-Control':'no-store'}).end();
  }catch(e){
    console.error('Google sign-in failed:',e.message);
    oauthError(res,'google_failed');
  }
}
const server=http.createServer(async(q,r)=>{
  const url=new URL(q.url,'http://localhost');
  if(q.method==='GET'&&url.pathname==='/auth/google'){
    if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET)return oauthError(r,'google_not_configured');
    const state=crypto.randomBytes(24).toString('hex');
    oauthStates.set(state,Date.now()+600000);
    const auth=new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search=new URLSearchParams({client_id:process.env.GOOGLE_CLIENT_ID,redirect_uri:googleCallbackUrl(),
      response_type:'code',scope:'openid email profile',state,prompt:'select_account'}).toString();
    r.writeHead(302,{Location:auth.toString(),
      'Set-Cookie':oauthCookie+'='+encodeURIComponent(state)+'; Path=/auth/google/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600',
      'Cache-Control':'no-store'}).end();return;
  }
  if(q.method==='GET'&&url.pathname==='/auth/google/callback'){await completeGoogleLogin(q,r,url);return}
  r.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});fs.createReadStream(__dirname+'/index.html').pipe(r)
});
const wss=new WebSocketServer({server,maxPayload:4096});
const send=(w,o)=>w&&w.readyState===1&&w.send(JSON.stringify(o));
const byName=n=>[...Object.values(users),...guestUsers.values()].find(u=>u.name.toLowerCase()===String(n).trim().toLowerCase());
const cast=(g,o,skip)=>[...g.players,...g.specs].forEach(w=>w!==skip&&send(w,o));
const roster=g=>cast(g,{t:'roster',code:g.code,host:g.players[0].name,players:g.players.map(w=>w.name)});
const info=g=>({t:'start',seed:g.seed,players:g.players.map(w=>w.name),picked:g.picked,doors:g.doors,
  states:Object.values(g.states),lucas:g.lucas,difficulty:g.difficulty,secret:g.secret,carFixed:g.carFixed,power:g.power});
function leave(w){const g=w.room;if(!g)return;w.room=null;
  const played=g.players.includes(w);
  if(played)delete g.states[w.name];
  g.players=g.players.filter(x=>x!==w);g.specs=g.specs.filter(x=>x!==w);
  if(!g.players.length){g.specs.forEach(s=>{send(s,{t:'end',text:'A partida acabou.'});s.room=null});rooms.delete(g.code)}
  else if(played){cast(g,{t:'gone',name:w.name});cast(g,{t:'host',name:g.players[0].name});roster(g)}}
function newRoom(w){leave(w);const code=crypto.randomBytes(2).toString('hex').toUpperCase();
  const g={code,players:[w],specs:[],seed:0,picked:[],doors:{},states:{},lucas:null,difficulty:'normal',secret:false,carFixed:false,power:false};rooms.set(code,g);w.room=g;return g}
function clearIdentity(w){
  leave(w);
  if(w.name&&online.get(w.name)===w)online.delete(w.name);
  if(w.guest&&w.email)guestUsers.delete(w.email);
  w.email=null;w.name=null;w.guest=false;
}

wss.on('connection',w=>{
  w.on('error',()=>{});
  w.on('message',d=>{let m;try{m=JSON.parse(d)}catch{return}
    if(!m)return;
    const err=msg=>send(w,{t:'err',msg});
    if(m.t==='googleCode'){
      const code=String(m.code||''),entry=googleCodes.get(code);googleCodes.delete(code);
      if(!entry||entry.expiresAt<Date.now())return err('O código do Google expirou. Tente entrar novamente.');
      const user=users[entry.email];if(!user)return err('Não foi possível encontrar sua conta Google.');
      const token=crypto.randomBytes(16).toString('hex');tokens.set(token,entry.email);
      clearIdentity(w);w.email=entry.email;w.name=user.name;w.guest=false;online.set(w.name,w);
      return send(w,{t:'in',name:w.name,token});
    }
    if(m.t==='guest'){
      clearIdentity(w);
      const email='guest:'+crypto.randomBytes(8).toString('hex');
      const name='Visitante-'+crypto.randomBytes(2).toString('hex').toUpperCase();
      guestUsers.set(email,{name,friends:[]});
      w.email=email;w.name=name;w.guest=true;online.set(name,w);
      return send(w,{t:'in',name,guest:true});
    }
    if(['signup','login','resume'].includes(m.t)){
      let email=String(m.email||'').trim().toLowerCase();const pass=String(m.pass||'');
      if(m.t==='resume'){email=tokens.get(m.token);if(!email)return send(w,{t:'logout'})}
      else if(m.t==='signup'){const name=String(m.name||'').replace(/[^\p{L}\p{N} _-]/gu,'').trim().slice(0,16);
        if(!email.includes('@')||pass.length<6||name.length<3)return err('Use um email válido, senha com 6 ou mais e nome com 3 ou mais letras.');
        if(users[email])return err('Essa conta já existe. Toque em Entrar.');
        if(byName(name))return err('Esse nome já está em uso.');
        make(email,pass,name)}
      else{const u=users[email];if(!u)return err('Conta não encontrada. Toque em Criar conta.');
        if(!u.salt||!u.hash)return err('Esta conta foi criada com Google. Use Entrar com Google.');
        if(hash(pass,u.salt)!==u.hash)return err('Senha errada.')}
      const token=m.t==='resume'?m.token:crypto.randomBytes(16).toString('hex');tokens.set(token,email);
      clearIdentity(w);w.email=email;w.name=users[email].name;w.guest=false;online.set(w.name,w);
      return send(w,{t:'in',name:w.name,token});
    }
    if(!w.name)return;
    const u=users[w.email]||guestUsers.get(w.email),g=w.room;
    switch(m.t){
      case 'addFriend':{if(w.guest)return err('Crie uma conta com email para salvar amigos.');
        const f=byName(m.name);if(!f||f===u)return err('Jogador não encontrado.');
        if(!u.friends.includes(f.name)){u.friends.push(f.name);save()}}
      case 'friends':send(w,{t:'friends',list:u.friends.map(n=>({n,on:online.has(n),play:!!online.get(n)?.room?.seed}))});break;
      case 'create':roster(newRoom(w));break;
      case 'join':{const r=rooms.get(String(m.code).trim().toUpperCase());
        if(!r)return err('Grupo não existe.');if(r.seed)return err('A partida já começou. Use Espectar.');
        if(r!==g){if(r.players.length>=4)return err('Grupo cheio.');leave(w);r.players.push(w);w.room=r}
        roster(r);break}
      case 'play':{const r=g&&g.players.includes(w)?g:newRoom(w);
        if(r.players[0]!==w)return err('Só quem criou o grupo começa a partida.');
        const difficulty=['easy','normal','hard','nightmare'].includes(m.difficulty)?m.difficulty:'normal';
        Object.assign(r,{seed:1+Math.floor(Math.random()*1e9),picked:[],doors:{},states:{},lucas:null,difficulty,secret:false,carFixed:false,power:false});cast(r,info(r));break}
      case 'spec':{const alvo=online.get(byName(m.name)?.name),r=alvo?.room;
        if(!r||!r.seed||alvo===w)return err('Essa pessoa não está jogando agora.');
        leave(w);r.specs.push(w);w.room=r;send(w,info(r));break}
      case 'leave':leave(w);break;
      case 's':{
        if(!g||!g.seed||!g.players.includes(w))return;
        const now=Date.now(),x=Number(m.x),z=Number(m.z),yaw=Number(m.yaw);
        if(now-(w.lastStateAt||0)<80||!Number.isFinite(x)||!Number.isFinite(z)||!Number.isFinite(yaw)||x<1.3||x>40.7||z<1.3||z>22.7)return;
        w.lastStateAt=now;
        const noise=Number(m.noise),state={t:'s',name:w.name,x,z,yaw:Math.atan2(Math.sin(yaw),Math.cos(yaw)),
          hidden:m.hidden===true,crouched:m.crouched===true,noise:Number.isFinite(noise)?Math.max(0,Math.min(5,noise)):0,
          flashlight:m.flashlight===true,dead:m.dead===true};
        g.states[w.name]=state;cast(g,state,w);break;
      }
      case 'lucas':{
        if(!g||!g.seed||g.players[0]!==w)return;
        const x=Number(m.x),z=Number(m.z),yaw=Number(m.yaw);
        if(!Number.isFinite(x)||!Number.isFinite(z)||!Number.isFinite(yaw)||x<1||x>41||z<1||z>23)return;
        const state=['Patrulhando','Descansando','Investigando som','Investigando esconderijos','Procurando','Perseguindo'].includes(m.state)?m.state:'Patrulhando';
        g.lucas={x,z,yaw:Math.atan2(Math.sin(yaw),Math.cos(yaw)),state};
        cast(g,{t:'lucas',...g.lucas},w);break;
      }
      case 'caught':{
        if(!g||!g.seed||g.players[0]!==w)return;
        const target=g.players.find(player=>player!==w&&player.name===m.name);
        if(target)send(target,{t:'caught',name:target.name});
        break;
      }
      case 'secret':{
        if(!g||!g.seed||!g.players.includes(w))return;
        g.secret=m.open===true;cast(g,{t:'secret',open:g.secret},w);break;
      }
      case 'car':{
        if(!g||!g.seed||!g.players.includes(w)||m.fixed!==true)return;
        g.carFixed=true;cast(g,{t:'car',fixed:true},w);break;
      }
      case 'power':{
        if(!g||!g.seed||!g.players.includes(w)||m.on!==true)return;
        g.power=true;cast(g,{t:'power',on:true},w);break;
      }
      case 'pick':case 'door':case 'end':
        if(!g||!g.seed||!g.players.includes(w))return;
        if(m.t==='pick')g.picked.push(m.id);
        if(m.t==='door')g.doors[m.k]=m.open;
        if(m.t==='end')g.seed=0;
        m.name=w.name;cast(g,m,w);
    }
  });
  w.on('close',()=>clearIdentity(w));
});
setInterval(()=>wss.clients.forEach(c=>c.ping()),30000);
server.listen(process.env.PORT||3000,()=>console.log('RUN WAY 2 no ar'));
