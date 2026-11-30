import { tJs } from "../shared/i18n.js";

/**
 * The Board panel in the Perch chat (#36): the tab that replaced Activity.
 *
 * Spliced INSIDE perchHubJs()'s IIFE (client.js), so it shares that scope's el / line /
 * clearEl / csrf / live / current. Same pattern as card-chip.js.
 *
 * What it shows, for the bot in this chat:
 *  - its board's cards in the Board's four lanes, from GET /dashboard/bot-board-api/bot/:id/cards
 *    (the lane is the server's, never the client's); this chat's card first, marked;
 *  - a field to add a card to this bot's board;
 *  - per card: Start now (bots with Perch, cards in Up next), a Move select (the Board's lane
 *    route, sending the version and result it saw), Archive, and the card's details link;
 *  - for a bot with no board, the Turn on form's action, then the lanes.
 * The activity lines stay in a collapsed Activity section below (#perch-activity-list).
 *
 * Rules:
 *  - Emitted inside a template literal: no backtick and no dollar-brace in the client code.
 *  - Card titles land through textContent on createElement nodes. Nothing assigns HTML.
 *  - It loads when the tab opens, when a turn leaves working, after an offer is accepted and
 *    after each of its own writes. It never polls. A load for a session or bot that is no
 *    longer current is dropped (bpGen).
 */
export function perchBoardPanelJs(lang = "en") {
  return `
  var BP_LANES=['needs_you','working','up_next','done'];
  var BP_LANE_LABEL={ needs_you:'${tJs("shell.laneNeedsYou", lang)}', working:'${tJs("shell.laneWorking", lang)}',
    up_next:'${tJs("shell.laneUpNext", lang)}', done:'${tJs("shell.laneDone", lang)}' };
  var BP_ADD='${tJs("perch.boardAdd", lang)}';
  var BP_ADD_PH='${tJs("perch.boardAddPlaceholder", lang)}';
  var BP_FOR_LATER='${tJs("botboard.giveLater", lang)}';
  var BP_START='${tJs("botboard.giveNow", lang)}';
  var BP_MOVE='${tJs("perch.boardMove", lang)}';
  var BP_ARCHIVE='${tJs("perch.boardArchive", lang)}';
  var BP_THIS_CHAT='${tJs("perch.boardThisChat", lang)}';
  var BP_EMPTY='${tJs("perch.boardEmpty", lang)}';
  var BP_MORE='${tJs("perch.boardDoneMore", lang)}';
  var BP_OFF='${tJs("perch.boardOff", lang)}';
  var BP_TURN_ON='${tJs("botbuilder.rowTurnOn", lang)}';
  var BP_DETAILS='${tJs("shell.cardDetails", lang)}';
  var BP_FAILED='${tJs("shell.offerFailed", lang)}';
  var BP_CONFIRM='${tJs("shell.confirmNotFullSuccess", lang)}';
  var bpGen=0;
  var bpThisCard=null;   /* this chat's card id, from the card chip's own lookup */
  var bpShown=false;     /* the Board tab is open: only then does a turn ending reload it */

  function bpJson(method,url,body){
    var opts={method:method,headers:{'X-Crow-Csrf':csrf()}};
    if(body!==undefined){ opts.headers['Content-Type']='application/json'; opts.body=JSON.stringify(body); }
    return fetch(url,opts).then(function(r){
      return r.json().catch(function(){return null;}).then(function(j){ return {ok:r.ok,status:r.status,j:j}; });
    },function(){ return {ok:false,status:0,j:null}; });
  }
  function bpButton(cls,text,fn){
    var b=document.createElement('button'); b.type='button'; b.className=cls; b.textContent=text; b.onclick=fn; return b;
  }
  function bpMsg(text){ var m=el('perch-board-msg'); if(m){ m.textContent=text||''; m.hidden=!text; } }

  /* Called by the card chip (card-chip.js drawCardChip) with this chat's card, or null. */
  function bpSetThisCard(id){
    var next=Number.isInteger(id)?id:null;
    if(next===bpThisCard) return;
    bpThisCard=next;
    if(bpShown) loadBoardPanel();
  }

  function bpCard(c,botPerch){
    var row=document.createElement('div'); row.className='bp-card'+(c.id===bpThisCard?' bp-this':'');
    row.setAttribute('data-card',String(c.id));
    var head=document.createElement('a'); head.className='bp-card-link';
    if(c.href) head.href=String(c.href);
    head.appendChild(line('bp-ref','#'+String(c.id)));
    head.appendChild(line('bp-title',String(c.title||'')));
    row.appendChild(head);
    if(c.id===bpThisCard) row.appendChild(line('bp-this-tag',BP_THIS_CHAT));
    var acts=document.createElement('div'); acts.className='bp-acts';
    if(c.lane==='up_next'&&botPerch) acts.appendChild(bpButton('bp-start',BP_START,function(){ bpStart(c); }));
    var sel=document.createElement('select'); sel.className='bp-move'; sel.setAttribute('aria-label',BP_MOVE+' #'+String(c.id));
    var first=document.createElement('option'); first.value=''; first.textContent=BP_MOVE; sel.appendChild(first);
    BP_LANES.forEach(function(l){
      if(l===c.lane) return;
      var o=document.createElement('option'); o.value=l; o.textContent=BP_LANE_LABEL[l]; sel.appendChild(o);
    });
    sel.onchange=function(){ if(sel.value) bpMove(c,sel.value,false); };
    acts.appendChild(sel);
    acts.appendChild(bpButton('bp-archive',BP_ARCHIVE,function(){ bpArchive(c); }));
    if(c.href){ var d=document.createElement('a'); d.className='bp-details'; d.href=String(c.href); d.textContent=BP_DETAILS; acts.appendChild(d); }
    row.appendChild(acts);
    return row;
  }

  function drawBoardPanel(j){
    var box=el('perch-board'); if(!box) return;
    clearEl(box);
    if(!j) return;
    if(j.board!=='on'){
      box.appendChild(line('bp-off',BP_OFF));
      if(j.turn_on) box.appendChild(bpButton('bp-turn-on',BP_TURN_ON,function(){ bpTurnOn(j.bot&&j.bot.id); }));
      return;
    }
    var perch=!!(j.bot&&j.bot.perch);
    var form=document.createElement('form'); form.className='bp-add';
    var input=document.createElement('input'); input.type='text'; input.id='perch-board-new'; input.maxLength=200;
    input.placeholder=BP_ADD_PH; input.setAttribute('aria-label',BP_ADD_PH);
    var add=document.createElement('button'); add.type='submit'; add.className='bp-add-btn'; add.textContent=perch?BP_ADD:BP_FOR_LATER;
    form.appendChild(input); form.appendChild(add);
    form.onsubmit=function(e){ if(e&&e.preventDefault) e.preventDefault(); bpAdd(j.project_id,input); };
    box.appendChild(form);
    var any=false;
    BP_LANES.forEach(function(l){
      var cards=(j.lanes&&j.lanes[l])||[];
      if(!cards.length) return;
      any=true;
      var sec=document.createElement('section'); sec.className='bp-lane'; sec.setAttribute('data-lane',l);
      var h=document.createElement('h4'); h.className='bp-lane-h';
      h.appendChild(line('bp-lane-name',BP_LANE_LABEL[l]));
      h.appendChild(line('bp-lane-n',String(j.counts&&j.counts[l]!=null?j.counts[l]:cards.length)));
      sec.appendChild(h);
      /* This chat's card leads its lane. */
      cards.slice().sort(function(a,b){ return (b.id===bpThisCard)-(a.id===bpThisCard); })
        .forEach(function(c){ sec.appendChild(bpCard(c,perch)); });
      if(l==='done'&&j.counts&&j.counts.done>cards.length&&j.bot){
        var more=document.createElement('a'); more.className='bp-more';
        more.href='/dashboard/bot-board?bot='+encodeURIComponent(String(j.bot.id)); more.textContent=BP_MORE;
        sec.appendChild(more);
      }
      box.appendChild(sec);
    });
    if(!any) box.appendChild(line('bp-empty',BP_EMPTY));
  }

  /* note: a message to keep on screen after the redraw (a write that failed). */
  function loadBoardPanel(note){
    var botId=current.botId; if(!botId) return;
    var gen=++bpGen, sid=current.sid;
    bpJson('GET','/dashboard/bot-board-api/bot/'+encodeURIComponent(botId)+'/cards').then(function(r){
      if(!live()||gen!==bpGen||current.sid!==sid||current.botId!==botId) return;
      if(!r.ok||!r.j){ bpMsg(BP_FAILED); return; }
      bpMsg(note||'');
      drawBoardPanel(r.j);
    });
  }
  function bpAfter(r){
    loadBoardPanel(!r.ok&&r.status!==409?BP_FAILED:'');
  }
  function bpAdd(projectId,input){
    var title=String(input.value||'').trim(); if(!title) return;
    bpJson('POST','/dashboard/bot-board-api/card',{title:title,project_id:projectId}).then(function(r){
      if(r.ok) input.value='';
      bpAfter(r);
    });
  }
  function bpStart(c){
    bpJson('POST','/dashboard/perch-api/cards/'+encodeURIComponent(String(c.id))+'/give',{bot_id:current.botId,start:true}).then(bpAfter);
  }
  function bpMove(c,to,acceptFailure){
    var body={to:to,from:c.lane,seen_result_id:c.latest_result_id==null?null:c.latest_result_id,seen_version:c.version};
    if(acceptFailure) body.accept_failure=true;
    bpJson('POST','/dashboard/shell-api/cards/'+encodeURIComponent(String(c.id))+'/lane',body).then(function(r){
      /* Accepting a failure or partial result is confirmed first, as on the Board. */
      if(r.status===409&&r.j&&r.j.reason==='confirm_failure'&&!acceptFailure){
        if(typeof window.confirm==='function'&&window.confirm(BP_CONFIRM)) return bpMove(c,to,true);
        return loadBoardPanel();
      }
      bpAfter(r);
    });
  }
  function bpArchive(c){
    bpJson('POST','/dashboard/bot-board-api/card/'+encodeURIComponent(String(c.id))+'/archive',{}).then(bpAfter);
  }
  /* Bot Builder's board_on form, sent from here; the answer is a redirect, so the panel reloads. */
  function bpTurnOn(botId){
    if(!botId) return;
    var f=new URLSearchParams(); f.set('action','board_on'); f.set('bot_id',String(botId)); f.set('return','board');
    fetch('/dashboard/bot-builder',{method:'POST',redirect:'manual',headers:{'X-Crow-Csrf':csrf(),'Content-Type':'application/x-www-form-urlencoded'},body:f.toString()})
      .then(function(){ loadBoardPanel(); },function(){ bpMsg(BP_FAILED); });
  }

  /* The tab opened (switchTab), or closed. */
  function boardPanelShown(on){ bpShown=!!on; if(bpShown) loadBoardPanel(); }
  /* A new session: forget the last bot's board. */
  function resetBoardPanel(){ bpGen++; bpThisCard=null; var b=el('perch-board'); if(b) clearEl(b); bpMsg(''); }
  /* A turn ended or an offer was accepted: the board may have changed. */
  function boardPanelChanged(){ if(bpShown) loadBoardPanel(); }
`;
}
