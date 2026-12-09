const $=selector=>document.querySelector(selector),$$=selector=>[...document.querySelectorAll(selector)];
const esc=value=>String(value??'').replace(/[&<>'"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
const fmt=value=>value===null||value===undefined||value===''?'—':value;
const parseAisTime=value=>{if(value===null||value===undefined||value==='')return NaN;const text=String(value).trim();if(/^\d+(?:\.\d+)?$/.test(text)){const numeric=Number(text);return numeric<1e12?numeric*1000:numeric}return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)?text:`${text}Z`)};
const vesselSeenAt=vessel=>parseAisTime(vessel.last_seen||vessel.source_last_seen||'');
const ago=value=>{if(!value)return'just now';const seconds=Math.max(0,(Date.now()-parseAisTime(value))/1000);if(seconds<60)return`${Math.floor(seconds)}s ago`;if(seconds<3600)return`${Math.floor(seconds/60)}m ago`;return`${Math.floor(seconds/3600)}h ago`};
let state=null,refreshRunning=false,refreshQueued=false,refreshFailures=0,selectedMapMmsi=null,activeMapArea=null,mapVesselsVisible=null;
let mapDisplayMode='labels';
let dashboardWeatherGeneration=0;
let dashboardWeatherMetadata=null,dashboardWeatherFetched=0;
let marineStreamUrl=null,marineAudioStopping=false;
try{mapDisplayMode=localStorage.getItem('baiamonteAisMapDisplay')==='focus'?'focus':'labels';activeMapArea=localStorage.getItem('baiamonteAisArea')}catch(error){}

function mapIsVisible(){return $('#overview').classList.contains('active')&&$('#sea-map').clientWidth>0&&$('#sea-map').clientHeight>0}
function mapAreas(cfg){return (cfg.map_areas||[{id:'baiamonte',name:'Baiamonte Sicily',bounds:cfg.bounds,enabled:true}]).filter(area=>area.enabled!==false)}
function selectedArea(cfg){const areas=mapAreas(cfg);return areas.find(area=>area.id===activeMapArea)||areas.find(area=>area.id===cfg.default_map_area)||areas[0]}
function vesselsForArea(vessels,area,timeoutMinutes=30){const cutoff=Date.now()-Math.max(1,Number(timeoutMinutes)||30)*60000;return vessels.filter(v=>{const seen=vesselSeenAt(v);return String(v.area_id||'baiamonte')===area.id&&Number.isFinite(seen)&&seen>=cutoff})}
function rerenderVisibleMap(){if(!state||!mapIsVisible())return;const area=selectedArea(state.config);requestAnimationFrame(()=>requestAnimationFrame(()=>renderMap(vesselsForArea(state.vessels||[],area,state.config.timeout_minutes),area.bounds,state.config)))}
function setMapArea(areaId){activeMapArea=areaId;selectedMapMmsi=null;resetOverviewMap();try{localStorage.setItem('baiamonteAisArea',areaId)}catch(error){}if(state)render(state);refresh()}
function renderAreaSwitch(cfg){const areas=mapAreas(cfg),area=selectedArea(cfg);activeMapArea=area.id;$('#map-area-switch').innerHTML=areas.map(item=>`<button type="button" data-area="${esc(item.id)}" aria-pressed="${item.id===area.id}">${esc(item.name)}</button>`).join('');$$('#map-area-switch [data-area]').forEach(node=>node.onclick=()=>setMapArea(node.dataset.area));$('#map-area-title').textContent=`${area.name} vessel positions`;$('#tv-link').href=`tv?area=${encodeURIComponent(area.id)}`;return area}
function showPage(id){const page=$(`#${id}`)?id:'overview';if(page!=='radio')stopMarineAudio('Stopped when you left Marine radio.');$$('.nav').forEach(node=>{const active=node.dataset.page===page;node.classList.toggle('active',active);if(active)node.setAttribute('aria-current','page');else node.removeAttribute('aria-current')});$$('.page').forEach(node=>node.classList.toggle('active',node.id===page));$('#page-title').textContent={overview:'Overview',fleet:'Live traffic',radio:'Marine radio',area:'Watch area'}[page]||'Overview';history.replaceState(null,'',`#${page}`);window.scrollTo({top:0,behavior:'smooth'});if(page==='overview'){resetOverviewMap();rerenderVisibleMap()}else if(page==='fleet'&&state)render(state)}
$$('.nav').forEach(node=>node.onclick=()=>showPage(node.dataset.page));$$('[data-go]').forEach(node=>node.onclick=()=>showPage(node.dataset.go));

const MAP_TILE=256;
const vesselFlag=mmsi=>window.BaiamonteVesselFlag(mmsi);
function overviewVesselIcon(v){const kind=String(v.vessel_type||v.vessel_class||v.message_description||'').toLowerCase();if(kind.includes('aid to navigation'))return'<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M12 2 21 15 12 32 3 15Z"/><circle cx="12" cy="15" r="4"/></svg>';if(kind.includes('base station'))return'<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M12 4v25M6 29h12M8 20l4-16 4 16M5 9a10 10 0 0 0 0 10M19 9a10 10 0 0 1 0 10"/></svg>';if(kind.includes('sail')||kind.includes('pleasure'))return'<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M12 2v24M11 5 4 22h7M13 8l7 14h-7M5 25h14l-3 6H8Z"/></svg>';if(kind.includes('cargo')||kind.includes('tanker')||kind.includes('passenger'))return'<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M12 2 20 10v17l-8 5-8-5V10Z"/><path d="M7 13h10M7 18h10M8 23h8"/></svg>';return'<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M12 2 20 12l-2 15-6 5-6-5-2-15Z"/><path d="M8 14h8v10H8z"/></svg>'}
function overviewVesselColor(v){const kind=String(v.vessel_type||v.vessel_class||v.message_description||'').toLowerCase();if(kind.includes('base station')||kind.includes('aid to navigation'))return'#aeb8c2';if(kind.includes('passenger')||kind.includes('ferry'))return'#55b6d9';if(kind.includes('tanker'))return'#e28a4a';if(kind.includes('fishing'))return'#6f9f62';if(kind.includes('law enforcement')||kind.includes('military')||kind.includes('search and rescue'))return'#dc6670';return'#d4af37'}
function geoPoint(lat,lon,zoom){const scale=MAP_TILE*2**zoom,sine=Math.max(-.9999,Math.min(.9999,Math.sin(lat*Math.PI/180)));return{x:(lon+180)/360*scale,y:(.5-Math.log((1+sine)/(1-sine))/(4*Math.PI))*scale}}
function dashboardView(bounds){const width=$('#sea-map').clientWidth,height=$('#sea-map').clientHeight,centerLat=(bounds.north+bounds.south)/2,centerLon=(bounds.east+bounds.west)/2;let zoom=2;for(let candidate=12;candidate>=2;candidate--){const nw=geoPoint(bounds.north,bounds.west,candidate),se=geoPoint(bounds.south,bounds.east,candidate);if(se.x-nw.x<=width*.86&&se.y-nw.y<=height*.82){zoom=candidate;break}}const center=geoPoint(centerLat,centerLon,zoom);return{zoom,width,height,left:center.x-width/2,top:center.y-height/2}}
function renderDashboardTiles(view,style){const layer=$('#dashboard-tiles'),signature=[style,view.zoom,Math.round(view.left),Math.round(view.top),Math.round(view.width),Math.round(view.height)].join(':');if(layer.dataset.signature===signature)return;layer.dataset.signature=signature;const count=2**view.zoom;layer.innerHTML='';for(let y=Math.max(0,Math.floor(view.top/MAP_TILE));y<=Math.min(count-1,Math.floor((view.top+view.height)/MAP_TILE));y++){for(let x=Math.floor(view.left/MAP_TILE);x<=Math.floor((view.left+view.width)/MAP_TILE);x++){const image=document.createElement('img');image.alt='';image.decoding='async';image.src=`api/map-tile/${style}/${view.zoom}/${((x%count)+count)%count}/${y}.png`;image.style.left=`${x*MAP_TILE-view.left}px`;image.style.top=`${y*MAP_TILE-view.top}px`;layer.appendChild(image)}}}
async function getDashboardWeatherMetadata(){if(dashboardWeatherMetadata&&Date.now()-dashboardWeatherFetched<300000)return dashboardWeatherMetadata;const response=await fetch('api/weather-maps',{cache:'no-store'});if(!response.ok)throw new Error(response.status);dashboardWeatherMetadata=await response.json();dashboardWeatherFetched=Date.now();return dashboardWeatherMetadata}
async function renderDashboardWeather(view,cfg){
  const generation=++dashboardWeatherGeneration,layer=$('#dashboard-weather'),status=$('#dashboard-weather-status');
  if(!cfg.weather_overlay_dashboard){layer.innerHTML='';delete layer.dataset.signature;status.hidden=true;return}
  try{
    const metadata=await getDashboardWeatherMetadata();if(generation!==dashboardWeatherGeneration)return;
    const frames=metadata&&metadata.radar&&metadata.radar.past||[],frame=frames[frames.length-1];if(!frame||!frame.path)throw new Error('no radar frame');
    const zoom=Math.min(view.zoom,7),scale=2**(view.zoom-zoom),size=MAP_TILE*scale,count=2**zoom;
    const signature=[frame.path,zoom,Math.round(view.left),Math.round(view.top),Math.round(view.width),Math.round(view.height),cfg.tv_weather_opacity||65].join(':');
    if(layer.dataset.signature===signature){status.hidden=false;return}layer.dataset.signature=signature;layer.innerHTML='';
    for(let y=Math.max(0,Math.floor(view.top/size));y<=Math.min(count-1,Math.floor((view.top+view.height)/size));y++){for(let x=Math.floor(view.left/size);x<=Math.floor((view.left+view.width)/size);x++){const image=document.createElement('img');image.alt='';image.src=`api/weather-tile${frame.path}/256/${zoom}/${((x%count)+count)%count}/${y}/2/1_1.png`;image.style.left=`${x*size-view.left}px`;image.style.top=`${y*size-view.top}px`;image.style.width=`${size}px`;image.style.height=`${size}px`;image.style.opacity=Math.max(.1,Math.min(1,Number(cfg.tv_weather_opacity||65)/100));layer.appendChild(image)}}
    status.textContent=`LIVE RAIN · ${new Date(frame.time*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}`;status.hidden=false;
  }catch(error){if(generation!==dashboardWeatherGeneration)return;status.textContent='RAIN RADAR UNAVAILABLE';status.hidden=false}
}
function mapVesselDetail(v){const info=vesselFlag(v.mmsi),status=v.area_status==='inbound'?'Inbound':v.area_status==='in_area'?'In area':'Nearby';return`<div class="map-detail-identity"><span>${info.flag}</span><div><small>${esc(info.country)} · MMSI ${esc(v.mmsi)}</small><b>${esc(v.name||'Unknown vessel')}</b><em>${esc(status)} · ${esc(v.station||v.source||'AIS')}</em></div></div><div class="map-detail-metrics"><span><small>SPEED</small><b>${esc(fmt(v.sog))} kn</b></span><span><small>COURSE</small><b>${esc(fmt(v.cog))}°</b></span><span><small>DESTINATION</small><b>${esc(v.destination||'Not broadcast')}</b></span><span><small>SIZE / DRAUGHT</small><b>${esc(v.ship_length?`${v.ship_length} × ${fmt(v.ship_width)} m`:'—')} · ${esc(v.draught?`${v.draught} m`:'—')}</b></span></div>`}
function showMapVessel(v){selectedMapMmsi=String(v.mmsi);const detail=$('#map-vessel-detail');$('#map-detail-content').innerHTML=mapVesselDetail(v);detail.hidden=false;$$('.vessel-marker').forEach(node=>node.classList.toggle('selected',node.dataset.mmsi===selectedMapMmsi))}
function hideMapVessel(){selectedMapMmsi=null;$('#map-vessel-detail').hidden=true;$$('.vessel-marker').forEach(node=>node.classList.remove('selected'))}
function layoutMapLabels(view){
  const cardWidth=view.width<620?142:168,cardHeight=44,gap=5,margin=7,capacity=Math.max(1,Math.floor((view.height-margin*2+gap)/(cardHeight+gap))),groups={west:[],east:[]};
  $$('.vessel-marker:not(.label-hidden)').forEach(node=>{const x=Number(node.dataset.mapX),y=Number(node.dataset.mapY),side=x<view.width/2?'west':'east';node.classList.remove('label-east','label-west');node.classList.add(`label-${side}`);groups[side].push({node,x,y,side})});
  Object.values(groups).forEach(items=>{
    items.sort((a,b)=>a.y-b.y);
    if(items.length>capacity){const keep=[];for(let index=0;index<capacity;index++)keep.push(items[Math.round(index*(items.length-1)/Math.max(1,capacity-1))]);items.forEach(item=>{if(!keep.includes(item))item.node.classList.add('label-hidden')});items=keep}
    const tops=items.map(item=>Math.max(margin,Math.min(view.height-cardHeight-margin,item.y-cardHeight/2)));
    for(let index=1;index<tops.length;index++)tops[index]=Math.max(tops[index],tops[index-1]+cardHeight+gap);
    if(tops.length&&tops[tops.length-1]>view.height-cardHeight-margin){tops[tops.length-1]=view.height-cardHeight-margin;for(let index=tops.length-2;index>=0;index--)tops[index]=Math.min(tops[index],tops[index+1]-cardHeight-gap)}
    items.forEach((item,index)=>{const cardX=item.side==='west'?margin:view.width-cardWidth-margin,cardY=tops[index],markerLeft=item.x-14,markerTop=item.y-17,label=item.node.querySelector('.map-vessel-label'),leader=item.node.querySelector('.map-label-leader'),endX=item.side==='west'?cardX+cardWidth:cardX,endY=cardY+cardHeight/2,dx=endX-item.x,dy=endY-item.y;label.style.left=`${cardX-markerLeft}px`;label.style.top=`${cardY-markerTop}px`;label.style.width=`${cardWidth}px`;leader.style.width=`${Math.hypot(dx,dy)}px`;leader.style.transform=`rotate(${Math.atan2(dy,dx)}rad)`})
  })
}
function renderMap(vessels,bounds,cfg){
  if(!mapIsVisible())return;
  const world=$('#map-world'),view=dashboardView(bounds);
  if(mapVesselsVisible===null)mapVesselsVisible=cfg.dashboard_map_vessels!==false;
  $('#dashboard-vessels-toggle').setAttribute('aria-pressed',String(mapVesselsVisible));$('#sea-map').dataset.display=mapDisplayMode;
  renderDashboardTiles(view,cfg.map_style||'standard');renderDashboardWeather(view,cfg);
  const existingMarkers=new Map($$('.vessel-marker').map(node=>[node.dataset.mmsi,node])),retainedMarkers=new Set();let positioned=0,selected=null;
  if(mapVesselsVisible)vessels.forEach(v=>{
    if(typeof v.latitude!=='number'||typeof v.longitude!=='number')return;
    const point=geoPoint(v.latitude,v.longitude,view.zoom),x=point.x-view.left,y=point.y-view.top;
    if(x<0||y<0||x>view.width||y>view.height)return;
    positioned+=1;const info=vesselFlag(v.mmsi),key=String(v.mmsi),node=existingMarkers.get(key)||document.createElement('button');if(!existingMarkers.has(key)){node.type='button';node.className='vessel-marker label-east';node.dataset.mmsi=key;world.appendChild(node)}retainedMarkers.add(key);node.classList.toggle('label-hidden',positioned>12);node.dataset.mapX=String(x);node.dataset.mapY=String(y);node.style.left=`${x}px`;node.style.top=`${y}px`;node.style.setProperty('--vessel-color',overviewVesselColor(v));node.title=`${info.country} · ${v.name||'Unknown vessel'} · ${fmt(v.sog)} kn`;
    const contentSignature=[v.name,v.vessel_type,v.vessel_class,v.sog,v.destination,v.last_seen,v.heading,v.cog].join('|');if(node.dataset.contentSignature!==contentSignature){node.dataset.contentSignature=contentSignature;node.innerHTML=`<span class="vessel-symbol" style="transform:rotate(${Number(v.heading??v.cog)||0}deg)">${overviewVesselIcon(v)}</span><span class="map-label-leader"></span><span class="map-vessel-label"><b>${info.flag} ${esc(v.name||'Unknown vessel')}</b><span>MMSI ${esc(v.mmsi)} · ${esc(v.vessel_type||v.vessel_class||'AIS contact')}</span><span>${esc(fmt(v.sog))} kn · ${esc(v.destination||'Destination not broadcast')}</span><em>${esc(ago(v.last_seen))}</em></span>`}node.onclick=event=>{event.stopPropagation();showMapVessel(v)};node.classList.toggle('selected',key===selectedMapMmsi);if(key===selectedMapMmsi)selected=v
  });
  existingMarkers.forEach((node,key)=>{if(!retainedMarkers.has(key))node.remove()});
  if(mapVesselsVisible&&mapDisplayMode==='labels')layoutMapLabels(view);if(mapVesselsVisible&&mapDisplayMode==='focus'&&selected)showMapVessel(selected);else if(mapDisplayMode==='labels'||!mapVesselsVisible)$('#map-vessel-detail').hidden=true;else if(selectedMapMmsi&&!selected)hideMapVessel();$('#map-empty').classList.toggle('hidden',!mapVesselsVisible||positioned>0)
}
function vesselRow(v){const info=vesselFlag(v.mmsi),area=v.area_status==='inbound'?'INBOUND':v.area_status==='in_area'?'IN AREA':'NEARBY';return`<div class="recent-row"><span class="recent-flag" title="${esc(info.country)}">${info.flag}</span><span><b>${esc(v.name||'Unknown vessel')}</b><small>${esc(area)} · ${esc(info.country)} · MMSI ${esc(v.mmsi)} · ${esc(v.destination||v.nav_status_string||'Status unavailable')}</small></span><em>${esc(fmt(v.sog))} kn</em></div>`}
function vesselCard(v){const info=vesselFlag(v.mmsi),mark=(v.call_sign||v.imo_number||'AIS').toString().slice(0,8);return`<article class="vessel-card"><div class="vessel-card-top"><div class="identity-mark"><span class="identity-flag" title="${esc(info.country)}"><small>FLAG</small><span class="card-flag">${info.flag}</span></span><span class="operator-mark">${esc(mark)}</span></div><span class="status">${esc(v.nav_status_string||'Not defined')}</span></div><h3>${esc(v.name||'Unknown vessel')}</h3><span class="mmsi">${esc(info.country)} · MID ${esc(info.mid||'—')} · MMSI ${esc(v.mmsi)} · ${esc(v.vessel_type||v.vessel_class||'Unknown type')}</span><div class="vessel-metrics"><div><small>SPEED</small><b>${esc(fmt(v.sog))} kn</b></div><div><small>COURSE</small><b>${esc(fmt(v.cog))}°</b></div><div><small>HEADING</small><b>${esc(fmt(v.heading))}°</b></div><div><small>SEEN</small><b>${esc(ago(v.last_seen))}</b></div></div><div class="destination"><span>Destination</span><b>${esc(v.destination||'Not broadcast')}</b></div></article>`}

async function startMarineAudio(){
  const player=$('#marine-player');if(!marineStreamUrl)return;
  marineAudioStopping=true;player.pause();player.src=`${marineStreamUrl}?listen=${Date.now()}`;player.load();marineAudioStopping=false;
  $('#marine-listen-status').textContent='Connecting…';$('#marine-listen-start').disabled=true;$('#marine-listen-stop').disabled=false;
  try{await player.play()}
  catch(error){stopMarineAudio('Playback blocked — press Start listening again.');console.error(error)}
}
function stopMarineAudio(message='Stopped'){
  const player=$('#marine-player');if(!player)return;
  marineAudioStopping=true;player.pause();player.removeAttribute('src');player.load();
  $('#marine-listen-status').textContent=message;$('#marine-listen-start').disabled=!marineStreamUrl;$('#marine-listen-stop').disabled=true;
  requestAnimationFrame(()=>{marineAudioStopping=false});
}

function renderMarineRadio(radio){
  const enabled=Boolean(radio.enabled),ready=Boolean(radio.ready),player=$('#marine-player'),stateText=radio.state||'Disabled';
  $('#marine-radio-badge').textContent=stateText;
  $('#marine-live-state').textContent=stateText;
  $('#marine-live-state').className=`marine-live-state ${ready?'ready':radio.error?'error':''}`;
  $('#marine-player-device').textContent=`Nooelec RTL-SDR ${fmt(radio.device)}`;
  $('#marine-device').textContent=`RTL-SDR ${fmt(radio.device)}`;
  $('#marine-gain').textContent=`${fmt(radio.gain)} dB`;
  $('#marine-ppm').textContent=`${fmt(radio.ppm)} PPM`;
  $('#marine-squelch').textContent=radio.auto_squelch!==false?'Automatic':`${fmt(radio.squelch)} dBFS`;
  const channels=radio.channels||[];
  $('#marine-channel-count').textContent=`${channels.length} channel${channels.length===1?'':'s'}`;
  $('#marine-channels').innerHTML=channels.map((channel,index)=>`<div class="marine-channel"><span><b>${esc(channel.label||`Channel ${index+1}`)}</b><small>Receive-only NFM</small></span><em>${esc(channel.frequency)} MHz</em></div>`).join('')||'<div class="empty">No marine channels configured.</div>';
  marineStreamUrl=ready&&radio.stream_url?radio.stream_url:null;
  $('#marine-listen-start').disabled=!marineStreamUrl||Boolean(player.getAttribute('src'));
  $('#marine-listen-stop').disabled=!player.getAttribute('src');
  if(!marineStreamUrl&&player.getAttribute('src'))stopMarineAudio(radio.state==='Device conflict'?'Stopped — radio device conflict.':'Stopped — receiver stream unavailable.');
  $('#marine-player-help').textContent=ready?'Use Start listening to connect. Pause, Stop listening, leaving this page, or hiding the app completely closes the live audio connection.':radio.error||(!enabled?'Enable Marine VHF after connecting the second Nooelec.':'Starting the second receiver and private audio stream…');
  const recover=$('#marine-recover'),resetBusy=['Recovery requested','Resetting USB'].includes(stateText);
  recover.disabled=!radio.recovery_allowed||resetBusy;
  recover.textContent=resetBusy?'Recovering…':'Recover VHF radio';
  $('#marine-recovery-detail').textContent=radio.usb_reset_error||(
    radio.last_usb_reset?`Last USB recovery ${ago(radio.last_usb_reset)} · ${radio.usb_resets||0} total`:
    radio.recovery_allowed?(radio.auto_usb_reset?`Automatic recovery enabled · limit ${radio.usb_reset_attempts}`:'Manual USB recovery ready'):
    'USB recovery is disabled in configuration.'
  );
}

async function recoverMarineRadio(){
  const button=$('#marine-recover');button.disabled=true;button.textContent='Recovering…';
  try{const response=await fetch('api/marine-radio/recover',{method:'POST',cache:'no-store'}),payload=await response.json();if(!response.ok)throw new Error(payload.message||`Recovery ${response.status}`);$('#marine-recovery-detail').textContent=payload.message;setTimeout(refresh,800)}
  catch(error){$('#marine-recovery-detail').textContent=error.message;button.disabled=false;button.textContent='Recover VHF radio'}
}

function render(data){
  state=data;
  const allVessels=data.vessels||[],cfg=data.config,area=renderAreaSwitch(cfg),vessels=vesselsForArea(allVessels,area,cfg.timeout_minutes),bounds=area.bounds,connected=data.connection==='Connected',feed=data.feed||{},decoder=data.decoder||{},proxy=data.rahamin_proxy||{},proxyArea=(proxy.areas||{})[area.id]||{},proxyOperational=proxyArea.state==='Connected'||(area.id==='miami'&&proxy.state==='Connected'&&!proxy.areas),operational=connected||proxyOperational||feed.received>0||decoder.state==='Running';
  $('#side-light').classList.toggle('online',operational);
  $('#hero-light').classList.toggle('online',operational);
  const receiverOperational=feed.state==='Receiving'||decoder.state==='Running';
  $('#side-status').textContent=proxyOperational?`${area.name} proxy online`:decoder.state==='Running'?'Local AIS-catcher online':receiverOperational?'AIS input receiving':connected?'AISHub connected':data.connection;
  $('#hero-status').textContent=proxyOperational?`Private Rahamin AIS ${area.name} vessel feed is online`:decoder.state==='Running'?'Local dual-channel AIS receiver is online':receiverOperational?'AIS receiver data is being decoded':connected?'Reciprocal AIS network is online':`AISHub ${String(data.connection).toLowerCase()}`;
  $('#receiver-status').textContent=proxyOperational?`${area.name} proxy connected`:receiverOperational?'Receiving AIS':data.connection;
  $('#vessel-count').textContent=`${vessels.length} active`;
  $('#nav-count').textContent=vessels.length;
  $('#fleet-badge').textContent=`${vessels.length} active`;
  $('#watch-mode').textContent=cfg.watchlist_count?`${cfg.watchlist_count} priority MMSI`:'All vessels';
  $('#map-mode').textContent=cfg.map_entities?'Enabled':'Overview only';
  $('#receiver-card-label').textContent=['udp','tcp'].includes(String(cfg.receiver_mode).toLowerCase())?'NETWORK AIS INPUT':'LOCAL AIS RECEIVER';
  $('#link-card').textContent=feed.state||data.connection;
  $('#link-detail').textContent=feed.receiver_address?`${feed.receiver_name} · ${feed.received} messages received`:(data.last_error||'Waiting for AIS hardware').slice(0,70);
  $('#watchlist-count').textContent=cfg.watchlist_count?`${cfg.watchlist_count} priority vessels`:'Open watch';
  $('#last-check').textContent=`Updated ${new Date(data.generated_at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;
  const latest=vessels[0];
  $('#latest-name').textContent=latest?.name||'No contacts yet';
  $('#latest-detail').textContent=latest?`${fmt(latest.sog)} kn · ${ago(latest.last_seen)}`:'The watch area is clear';
  $('#bounds-label').textContent=`${bounds.south.toFixed(3)}, ${bounds.west.toFixed(3)} → ${bounds.north.toFixed(3)}, ${bounds.east.toFixed(3)}`;
  renderMap(vessels,bounds,cfg);
  $('#recent-vessels').innerHTML=vessels.length?vessels.slice(0,4).map(vesselRow).join(''):'<div class="empty">No vessel broadcasts received in this watch area yet.</div>';
  if($('#fleet').classList.contains('active'))$('#fleet-grid').innerHTML=vessels.length?vessels.map(vesselCard).join(''):'<article class="panel empty">No positioned AIS broadcasts have arrived in this watch area yet.</article>';
  const events=(data.events||[]).filter(event=>{const eventArea=event.area_id||(String(event.message||'').includes('Rahamin Miami')?'miami':'baiamonte');return String(eventArea)===area.id});
  $('#events').innerHTML=events.length?events.slice(0,5).map(event=>`<div class="event-row"><div class="vessel-icon"><svg><use href="#i-radar"/></svg></div><span><b>${esc(event.message)}</b><small>${esc(ago(event.time))}</small></span></div>`).join(''):'<div class="empty">The operations journal is ready for the first contact.</div>';
  $('#north').textContent=bounds.north.toFixed(6);$('#south').textContent=bounds.south.toFixed(6);$('#east').textContent=bounds.east.toFixed(6);$('#west').textContent=bounds.west.toFixed(6);
  $('#class-b').textContent=cfg.include_class_b?'Included':'Excluded';
  $('#timeout').textContent=`${cfg.timeout_minutes} minutes`;
  $('#entities').textContent=cfg.map_entities?'Enabled':'Disabled';
  $('#decoder-title').textContent=decoder.enabled?`AIS-catcher ${decoder.version||''}`.trim():'External decoded receiver';
  $('#decoder-status').textContent=decoder.state||'Not enabled';
  $('#decoder-device').textContent=decoder.enabled?`RTL-SDR ${fmt(decoder.device)}`:String(cfg.receiver_mode||'external').toUpperCase();
  $('#decoder-tuning').textContent=decoder.enabled?`${fmt(decoder.gain)} dB · ${fmt(decoder.ppm)} PPM`:'Handled by receiver';
  $('#decoder-bandwidth').textContent=decoder.enabled?`${fmt(decoder.bandwidth)} · AGC ${decoder.rtl_agc?'on':'off'} · bias ${decoder.bias_tee?'on':'off'}`:'NMEA input';
  renderMarineRadio(data.marine_vhf||{});
  const logEntries=data.receiver_log||[];
  $('#receiver-log').innerHTML=logEntries.length?logEntries.slice(0,30).map(item=>`<div class="receiver-log-row"><time>${esc(new Date(item.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}))}</time><span>${esc(item.message)}</span></div>`).join(''):'<div class="empty">Receiver activity will appear here.</div>';
  const airport=data.flightaware_weather||{};$('#airport-weather-title').textContent=airport.airport?`${airport.airport} airport observation`:'Airport observation';$('#airport-weather').textContent=!airport.enabled?'Disabled in app configuration':airport.error?airport.error:[airport.weather,airport.temperature_c!==null&&airport.temperature_c!==undefined?`${airport.temperature_c}°C`:'',airport.wind_speed_kts!==null&&airport.wind_speed_kts!==undefined?`Wind ${airport.wind_speed_kts} kt`:'',airport.visibility_miles!==null&&airport.visibility_miles!==undefined?`Visibility ${airport.visibility_miles} mi`:''].filter(Boolean).join(' · ')||'Waiting for FlightAware observation';
}

const overviewMap=$('#sea-map'),overviewWorld=$('#map-world');
const overviewView={x:0,y:0,scale:1};
let mapDragging=false,mapPointerX=0,mapPointerY=0,mapPinchDistance=0;
let overviewResetTimer=null;
const mapPointers=new Map();
function applyOverviewView(){
  const limitX=overviewMap.clientWidth*.75,limitY=overviewMap.clientHeight*.75;
  overviewView.x=Math.max(-limitX,Math.min(limitX,overviewView.x));
  overviewView.y=Math.max(-limitY,Math.min(limitY,overviewView.y));
  overviewWorld.style.setProperty('--overview-inverse-scale',String(1/overviewView.scale));overviewWorld.style.transform=`translate(${overviewView.x}px,${overviewView.y}px) scale(${overviewView.scale})`;
}
function scheduleOverviewReset(){clearTimeout(overviewResetTimer);overviewResetTimer=setTimeout(resetOverviewMap,30000)}
function changeOverviewZoom(amount){overviewView.scale=Math.max(.7,Math.min(3,overviewView.scale+amount));applyOverviewView();scheduleOverviewReset()}
function changeOverviewHeight(amount){const height=Math.max(260,Math.min(720,overviewMap.getBoundingClientRect().height+amount));overviewMap.style.height=`${Math.round(height)}px`;try{localStorage.setItem('baiamonteOverviewMapHeight',String(Math.round(height)))}catch(error){}applyOverviewView();rerenderVisibleMap()}
function resetOverviewMap(){clearTimeout(overviewResetTimer);overviewResetTimer=null;overviewView.x=0;overviewView.y=0;overviewView.scale=1;applyOverviewView()}
overviewMap.addEventListener('pointerdown',event=>{
  if(event.target.closest('.map-controls,.vessel-marker,.map-vessel-detail'))return;
  const bounds=overviewMap.getBoundingClientRect();
  if(event.clientX>bounds.right-30&&event.clientY>bounds.bottom-30)return;
  mapPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});mapDragging=true;mapPointerX=event.clientX;mapPointerY=event.clientY;overviewMap.classList.add('dragging');overviewMap.setPointerCapture(event.pointerId);if(mapPointers.size===2){const points=[...mapPointers.values()];mapPinchDistance=Math.hypot(points[0].x-points[1].x,points[0].y-points[1].y)}
});
overviewMap.addEventListener('pointermove',event=>{if(!mapPointers.has(event.pointerId))return;mapPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});if(mapPointers.size===2){const points=[...mapPointers.values()],distance=Math.hypot(points[0].x-points[1].x,points[0].y-points[1].y);if(mapPinchDistance)changeOverviewZoom((distance-mapPinchDistance)/220);mapPinchDistance=distance;return}if(!mapDragging)return;overviewView.x+=event.clientX-mapPointerX;overviewView.y+=event.clientY-mapPointerY;mapPointerX=event.clientX;mapPointerY=event.clientY;applyOverviewView();scheduleOverviewReset()});
function stopMapPointer(event){mapPointers.delete(event.pointerId);mapPinchDistance=0;mapDragging=mapPointers.size>0;overviewMap.classList.toggle('dragging',mapDragging);if(overviewMap.hasPointerCapture(event.pointerId))overviewMap.releasePointerCapture(event.pointerId)}
overviewMap.addEventListener('pointerup',stopMapPointer);
overviewMap.addEventListener('pointercancel',stopMapPointer);
overviewMap.addEventListener('wheel',event=>{event.preventDefault();changeOverviewZoom(event.deltaY<0?.15:-.15)},{passive:false});
$('#map-zoom-in').onclick=()=>changeOverviewZoom(.2);
$('#map-zoom-out').onclick=()=>changeOverviewZoom(-.2);
$('#map-size-up').onclick=()=>changeOverviewHeight(60);
$('#map-size-down').onclick=()=>changeOverviewHeight(-60);
$('#map-reset').onclick=resetOverviewMap;
$('#dashboard-vessels-toggle').onclick=()=>{mapVesselsVisible=!mapVesselsVisible;if(!mapVesselsVisible)hideMapVessel();rerenderVisibleMap()};
function setMapDisplay(mode){mapDisplayMode=mode==='focus'?'focus':'labels';try{localStorage.setItem('baiamonteAisMapDisplay',mapDisplayMode)}catch(error){}$$('[data-map-display]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.mapDisplay===mapDisplayMode)));$('#map-mode-hint').textContent=mapDisplayMode==='labels'?'All nearby vessels labeled · drag or pinch to explore':'Tap a vessel to open its full details';if(mapDisplayMode==='labels')hideMapVessel();rerenderVisibleMap()}
$$('[data-map-display]').forEach(button=>button.onclick=()=>setMapDisplay(button.dataset.mapDisplay));
$('#map-detail-close').onclick=event=>{event.stopPropagation();hideMapVessel()};
setMapDisplay(mapDisplayMode);
try{
  const savedHeight=Number(localStorage.getItem('baiamonteOverviewMapHeight'));
  if(savedHeight>=260&&savedHeight<=720)overviewMap.style.height=`${savedHeight}px`;
  new ResizeObserver(entries=>{const height=Math.round(entries[0].contentRect.height);if(height>=260&&height<=720)localStorage.setItem('baiamonteOverviewMapHeight',String(height));applyOverviewView();rerenderVisibleMap()}).observe(overviewMap);
}catch(error){console.debug('Map size preference is unavailable',error)}
async function refresh(){if(refreshRunning){refreshQueued=true;return}refreshRunning=true;const requestedArea=activeMapArea,button=$('#refresh');button.disabled=true;try{const areaQuery=requestedArea?`?area=${encodeURIComponent(requestedArea)}`:'';const response=await fetch(`api/status${areaQuery}`,{cache:'no-store'});if(!response.ok)throw new Error(`Dashboard API ${response.status}`);const data=await response.json();refreshFailures=0;if(!requestedArea||requestedArea===activeMapArea)render(data)}catch(error){refreshFailures+=1;$('#last-check').textContent=state?'Update delayed · retrying':'Connecting to dashboard…';if(!state&&refreshFailures>=3){$('#receiver-status').textContent='Dashboard unavailable';$('#hero-status').textContent='Waiting for the Baiamonte AIS service'}console.error(error)}finally{refreshRunning=false;button.disabled=false;if(refreshQueued){refreshQueued=false;refresh()}}}
$('#refresh').onclick=refresh;$('#marine-recover').onclick=recoverMarineRadio;$('#marine-listen-start').onclick=startMarineAudio;$('#marine-listen-stop').onclick=()=>stopMarineAudio();$('#marine-player').addEventListener('playing',()=>{$('#marine-listen-status').textContent='Listening';$('#marine-listen-start').disabled=true;$('#marine-listen-stop').disabled=false});$('#marine-player').addEventListener('waiting',()=>{if(!marineAudioStopping&&$('#marine-player').getAttribute('src'))$('#marine-listen-status').textContent='Buffering…'});$('#marine-player').addEventListener('stalled',()=>{if(!marineAudioStopping&&$('#marine-player').getAttribute('src'))$('#marine-listen-status').textContent='Reconnecting audio…'});$('#marine-player').addEventListener('error',()=>{if(!marineAudioStopping&&$('#marine-player').getAttribute('src'))stopMarineAudio('Audio connection failed — try Start listening again.')});showPage(location.hash.slice(1)||'overview');refresh();setInterval(()=>{if(!document.hidden)refresh()},10000);document.addEventListener('visibilitychange',()=>{if(document.hidden)stopMarineAudio('Stopped while the app is hidden.');else{resetOverviewMap();rerenderVisibleMap();refresh()}});addEventListener('pagehide',()=>stopMarineAudio());addEventListener('beforeunload',()=>stopMarineAudio());addEventListener('resize',rerenderVisibleMap);
