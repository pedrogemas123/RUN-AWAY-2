const http=require('http'),fs=require('fs'),crypto=require('crypto'),{WebSocketServer}=require('ws');
const DB=__dirname+'/users.json';
let users={};try{users=JSON.parse(fs.readFileSync(DB))}catch{}
const save=()=>fs.writeFile(DB,JSON.stringify(users),()=>{});
const hash=(p,s)=>crypto.scryptSync(p,s,32).toString('hex');
function make(email,pass,name){const salt=crypto.randomBytes(8).toString('hex');
  users[email]={name,salt,hash:hash(pass,salt),friends:users[email]?.friends||[]};save()}
const {EMAIL_DONO,SENHA_DONO,NOME_DONO='Parisi'}=process.env;
if(EMAIL_DONO&&SENHA_DONO)make(EMAIL_DONO.trim().toLowerCase(),SENHA_DONO,NOME_DONO);

const server=http.createServer((q,r)=>{r.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});fs.createReadStream(__dirname+'/index.html').pipe(r)});
const wss=new WebSocketServer({server,maxPayload:4096});
const tokens=new Map(),online=new Map(),rooms=new Map(),guestUsers=new Map();
const send=(w,o)=>w&&w.readyState===1&&w.send(JSON.stringify(o));
const byName=n=>[...Object.values(users),...guestUsers.values()].find(u=>u.name.toLowerCase()===String(n).trim().toLowerCase());
const cast=(g,o,skip)=>[...g.players,...g.specs].forEach(w=>w!==skip&&send(w,o));
const roster=g=>cast(g,{t:'roster',code:g.code,host:g.players[0].name,players:g.players.map(w=>w.name)});
const info=g=>({t:'start',seed:g.seed,players:g.players.map(w=>w.name),picked:g.picked,doors:g.doors});
function leave(w){const g=w.room;if(!g)return;w.room=null;
  const played=g.players.includes(w);
  g.players=g.players.filter(x=>x!==w);g.specs=g.specs.filter(x=>x!==w);
  if(!g.players.length){g.specs.forEach(s=>{send(s,{t:'end',text:'A partida acabou.'});s.room=null});rooms.delete(g.code)}
  else if(played){cast(g,{t:'gone',name:w.name});roster(g)}}
function newRoom(w){leave(w);const code=crypto.randomBytes(2).toString('hex').toUpperCase();
  const g={code,players:[w],specs:[],seed:0,picked:[],doors:{}};rooms.set(code,g);w.room=g;return g}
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
        Object.assign(r,{seed:1+Math.floor(Math.random()*1e9),picked:[],doors:{}});cast(r,info(r));break}
      case 'spec':{const alvo=online.get(byName(m.name)?.name),r=alvo?.room;
        if(!r||!r.seed||alvo===w)return err('Essa pessoa não está jogando agora.');
        leave(w);r.specs.push(w);w.room=r;send(w,info(r));break}
      case 'leave':leave(w);break;
      case 's':case 'lucas':case 'pick':case 'door':case 'end':
        if(!g||!g.seed||!g.players.includes(w))return;
        if(m.t==='lucas'&&g.players[0]!==w)return;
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
