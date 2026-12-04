import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useThemeStore } from "../../../store/useThemeStore";
import { useAuthStore } from "../../../store/useAuthStore";
import AnimalEasterEggs, { SittingBird, Flower, Snake } from "./AnimalEasterEggs";
import { useNexusStore } from "../../../store/useNexusStore";
import NexusActionOverlay from "../../nexus/NexusActionOverlay";

/* ── EXACT CODES FROM PASTEL THEME ── */

const FLOATIES = [
  { x: "12%", y: "15%", char: "✦", size: 28, color: "#f8c8e8", opacity: 0.85, dur: 2.8 },
  { x: "82%", y: "10%", char: "✦", size: 24, color: "#e8c8f8", opacity: 0.75, dur: 3.1 },
  { x: "92%", y: "25%", char: "✨", size: 36, color: "#ffd6f0", opacity: 0.8, dur: 2.5 },
  { x: "76%", y: "35%", char: "✺", size: 20, color: "#ffb8d8", opacity: 0.65, dur: 3.4 },
  { x: "85%", y: "45%", char: "🎀", size: 30, color: "#e0c8ff", opacity: 0.85, dur: 2.9 },
  { x: "90%", y: "60%", char: "☽", size: 48, color: "#f0d8ff", opacity: 0.7, dur: 4.0 },
  { x: "8%", y: "55%", char: "🦋", size: 24, color: "#c8f0e0", opacity: 0.8, dur: 3.2 },
  { x: "2%", y: "75%", char: "✦", size: 24, color: "#ffd8ee", opacity: 0.55, dur: 2.7 },
  { x: "32%", y: "85%", char: "💖", size: 28, color: "#ffaad0", opacity: 0.75, dur: 3.5 },
  { x: "65%", y: "12%", char: "🌸", size: 32, color: "#ffd0e8", opacity: 0.8, dur: 3.9 },
  { x: "55%", y: "88%", char: "⋆", size: 40, color: "#ffc8e8", opacity: 0.55, dur: 5.0 },
  { x: "20%", y: "30%", char: "🧚‍♀️", size: 30, color: "#d8c8ff", opacity: 0.65, dur: 4.5 },
  { x: "45%", y: "18%", char: "✨", size: 26, color: "#ffaadd", opacity: 0.85, dur: 3.8 },
  { x: "72%", y: "78%", char: "💕", size: 28, color: "#ffaadd", opacity: 0.85, dur: 3.3 },
  { x: "15%", y: "90%", char: "🎀", size: 26, color: "#ffaadd", opacity: 0.75, dur: 4.1 },
  { x: "25%", y: "5%", char: "🌷", size: 35, color: "#ffaadd", opacity: 0.85, dur: 3.6 },
];

export function SparkleClick() {
  const [sparks, setSparks] = useState([]);
  const containerRef = useRef(null);

  useEffect(() => {
    const handler = (e) => {
      if (!containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      const id = Date.now();
      const items = Array.from({length:8}, (_,i) => ({
        id: id+i,
        x, y,
        dx: (Math.random()-0.5)*120,
        dy: (Math.random()-1.2)*120,
        char: ["✦","♡","✿","⋆","★","✨"][Math.floor(Math.random()*6)],
        color: ["#ff8ec8","#cc88ff","#88ccff","#ffcc88","#88ffcc","#ff479c"][Math.floor(Math.random()*6)],
        size: Math.random() * 20 + 15
      }));
      setSparks(p => [...p, ...items]);
      setTimeout(() => setSparks(p => p.filter(s => !items.find(i=>i.id===s.id))), 2200);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, []);

  return (
    <div ref={containerRef} style={{ position:"absolute", inset:0, pointerEvents:"none", zIndex:9999, overflow:"hidden" }}>
      {sparks.map(s => (
        <span key={s.id} style={{
          position:"absolute", left:s.x, top:s.y,
          fontSize:s.size, color:s.color, lineHeight:1,
          animation:"sparkFly 2.2s cubic-bezier(0.1, 0.4, 0.2, 1) forwards",
          "--dx": s.dx+"px", "--dy": s.dy+"px",
          transformOrigin:"center",
          filter: "drop-shadow(0 0 5px rgba(255,255,255,0.8))"
        }}>{s.char}</span>
      ))}
    </div>
  );
}

export function BgClouds() {
  return (
    <div style={{ position:"absolute", inset:0, overflow:"hidden", pointerEvents:"none", animation: "cloudShift 18s ease-in-out infinite alternate" }}>
      <div style={{ position:"absolute", left:"-10%", top:"-5%", width:"50vw", height:"50vh", background:"radial-gradient(ellipse, rgba(255,160,210,0.7) 0%, transparent 70%)", filter:"blur(40px)", animation: "breathe 8s ease-in-out infinite alternate" }}/>
      <div style={{ position:"absolute", right:"-10%", top:"-10%", width:"50vw", height:"50vh", background:"radial-gradient(ellipse, rgba(220,190,255,0.65) 0%, transparent 70%)", filter:"blur(40px)", animation: "breathe 10s ease-in-out infinite alternate-reverse" }}/>
      <div style={{ position:"absolute", left:"10%", bottom:"-10%", width:"60vw", height:"50vh", background:"radial-gradient(ellipse, rgba(180,240,255,0.6) 0%, transparent 70%)", filter:"blur(45px)", animation: "breathe 12s ease-in-out infinite alternate" }}/>
      <div style={{ position:"absolute", right:"5%", bottom:"0%", width:"50vw", height:"45vh", background:"radial-gradient(ellipse, rgba(255,180,225,0.55) 0%, transparent 70%)", filter:"blur(38px)" }}/>
      <div style={{ position:"absolute", left:"35%", top:"20%", width:"40vw", height:"40vh", background:"radial-gradient(ellipse, rgba(255,235,180,0.4) 0%, transparent 70%)", filter:"blur(50px)" }}/>
    </div>
  );
}

export function Floaties() {
  return (
    <div style={{ position:"absolute", inset:0, pointerEvents:"none" }}>
      {FLOATIES.map((s, i) => (
        <span key={i} style={{
          position:"absolute", left:s.x, top:s.y,
          fontSize:s.size, color:s.color, opacity:s.opacity, lineHeight:1,
          animation:`starPulse ${s.dur}s ease-in-out infinite`,
          animationDelay:`${i*0.28}s`,
          userSelect:"none",
        }}>{s.char}</span>
      ))}
    </div>
  );
}

export function CuteBadge({ label, color }) {
  return (
    <div style={{
      position:"absolute", top:10, right:10,
      background: color,
      borderRadius:20, padding:"2px 8px",
      fontSize:8.5, fontWeight:800, letterSpacing:"0.1em",
      color:"white", textTransform:"uppercase",
      boxShadow:"0 1px 6px rgba(0,0,0,0.08)",
      display:"flex", alignItems:"center", gap:3,
    }}>✨ {label}</div>
  );
}

export function StatusPill() {
  return (
    <div style={{
      display:"inline-flex", alignItems:"center", gap:8,
      background:"rgba(255,255,255,0.65)", backdropFilter:"blur(12px)",
      borderRadius:30, padding:"6px 16px 6px 10px",
      border:"1.5px solid rgba(255,180,220,0.8)",
      marginBottom:12,
      boxShadow:"0 2px 14px rgba(255,150,200,0.3), inset 0 0 10px rgba(255,255,255,1)",
    }}>
      <span style={{ width:10, height:10, borderRadius:"50%", background:"#ff479c", boxShadow:"0 0 10px #ff479c", display:"inline-block", animation:"pulse 1.2s ease-in-out infinite" }}/>
      <span style={{ fontSize:11, fontWeight:900, letterSpacing:"0.22em", color:"#e8338a", textTransform:"uppercase" }}>STATUS: GLOWING 💖</span>
    </div>
  );
}

export function HeroTitle() {
  return (
    <div className="relative">
      <h1 style={{
        margin:"0 0 4px 0", fontSize:44, fontWeight:900,
        letterSpacing:"0.04em", textTransform:"uppercase", lineHeight:1,
        background:"linear-gradient(90deg, #ff479c 0%, #ff85cc 30%, #e860ff 60%, #9b72ff 100%)",
        WebkitBackgroundClip:"text", WebkitTextFillColor:"transparent", backgroundClip:"text",
        backgroundSize: "200% auto",
        animation: "shimmer 5s linear infinite",
        filter:"drop-shadow(0 4px 10px rgba(255,100,200,0.3))",
        position:"relative", display:"inline-block"
      }}>Welcome to Orbit
        <span style={{
          position:"absolute", top:-12, right:-32,
          fontSize:32, WebkitTextFillColor:"initial", color:"#ffcc44",
          filter:"drop-shadow(0 2px 6px rgba(255,180,0,0.6))",
          animation:"starPulse 1.5s ease-in-out infinite",
        }}>👑</span>
        <span style={{
          position:"absolute", bottom:-5, left:-20,
          fontSize:24, WebkitTextFillColor:"initial", 
          animation:"float 3s ease-in-out infinite alternate"
        }}>🌸</span>
      </h1>
    </div>
  );
}

export function TruePastelFeatureCard({ cfg, cardRef, onClick }) {
  return (
    <div ref={cardRef} onClick={onClick} style={{
      background:cfg.bg, border:cfg.border, borderRadius:20,
      backdropFilter:"blur(12px)", padding:"16px 18px",
      display:"flex", flexDirection:"column", gap:8,
      cursor:"pointer", position:"relative", height:"100%", minHeight:140,
      transition:"transform 0.22s, box-shadow 0.22s",
      boxShadow:"0 4px 18px rgba(200,160,220,0.15)",
    }}
    onMouseEnter={e=>{ e.currentTarget.style.transform="scale(1.022) translateY(-3px)"; e.currentTarget.style.boxShadow="0 10px 30px rgba(200,140,220,0.35)"; }}
    onMouseLeave={e=>{ e.currentTarget.style.transform="scale(1)";      e.currentTarget.style.boxShadow="0 4px 18px rgba(200,160,220,0.15)"; }}
    >
      {cfg.badge && <CuteBadge label={cfg.badge} color={cfg.badgeColor} />}
      <div style={{ width:36, height:36, borderRadius:12, background:cfg.iconBg, display:"flex", alignItems:"center", justifyContent:"center", fontSize:16 }}>{cfg.icon}</div>
      <div style={{ fontSize:9.5, fontWeight:800, letterSpacing:"0.13em", color:cfg.accent, textTransform:"uppercase", marginTop:2 }}>{cfg.title}</div>
      <div style={{ fontSize:11, color:"rgba(110,88,118,0.72)", lineHeight:1.55 }}>{cfg.desc}</div>
      <div style={{ position:"absolute", bottom:32, left:18, right:18, height:"0.5px", background:cfg.line }}/>
      <div style={{ position:"absolute", bottom:11, right:14, fontSize:13, color:cfg.accent, opacity:0.38, fontWeight:"bold" }}>{cfg.bottomIcon}</div>
    </div>
  );
}

export const PASTEL_CARDS = [
  {
    bg:"linear-gradient(135deg, rgba(252,210,235,0.85) 0%, rgba(255,225,245,0.78) 100%)",
    border:"1px solid rgba(235,175,215,0.55)",
    iconBg:"rgba(220,140,195,0.2)", accent:"#c060a8",
    icon:"🎮", title:"ORBIT GAMES",
    desc:"Coming soon. A new way to play together.",
    bottomIcon:"🔒", line:"rgba(215,165,200,0.38)",
    badge:"locked", badgeColor:"linear-gradient(90deg,#b0b0b0,#808080)",
    route: null
  },
  {
    bg:"linear-gradient(135deg, rgba(255,225,198,0.85) 0%, rgba(255,238,215,0.78) 100%)",
    border:"1px solid rgba(245,192,152,0.55)",
    iconBg:"rgba(255,142,180,0.2)", accent:"#e8338a",
    icon:"💖", title:"ADD CONTACT",
    desc:"Connect instantly with a friend by their username or ID",
    bottomIcon:"↓", line:"rgba(232,188,158,0.38)",
    badge:null,
    route: null
  },
  {
    bg:"linear-gradient(135deg, rgba(192,235,215,0.85) 0%, rgba(210,248,228,0.78) 100%)",
    border:"1px solid rgba(152,215,183,0.55)",
    iconBg:"rgba(68,168,118,0.18)", accent:"#3d9878",
    icon:"⚙️", title:"CUSTOMIZE",
    desc:"Configure your orbit behavior and preferences",
    bottomIcon:"↑", line:"rgba(158,215,188,0.38)",
    badge:null,
    route: "/settings"
  },
];

export function TruePastelDashboard({ onAddContact }) {
  const navigate = useNavigate();
  const { nexusActionView, setNexusActionView } = useNexusStore();

  return (
    <div style={{
      position:"relative", width:"100%", height:"100%", overflow:"hidden",
      fontFamily:"'Nunito', 'Varela Round', system-ui, sans-serif",
      background:"linear-gradient(145deg, #ffd4ee 0%, #f8c0dc 8%, #f0ccf8 18%, #d0d4f8 32%, #bce4f8 46%, #c0eee8 62%, #ccf0d8 78%, #d8f4e4 100%)",
      backgroundSize: "200% 200%",
      animation: "bgShift 12s ease-in-out infinite alternate",
      cursor:"url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='32' height='32' viewBox='0 0 32 32'%3E%3Ctext y='24' font-size='24'%3E✨%3C/text%3E%3C/svg%3E\") 16 16, auto",
      borderRadius: "2rem",
      padding: "50px 26px 18px 26px",
      display:"flex", flexDirection:"column", gap:12,
      border: "4px solid rgba(255,255,255,0.6)",
      boxShadow: "0 0 40px rgba(255,150,210,0.5)"
    }}>
      <style>{`
        @keyframes starPulse {
          0%,100%{ opacity:0.45; transform:scale(1) rotate(0deg); }
          50%{ opacity:0.9; transform:scale(1.18) rotate(14deg); }
        }
        @keyframes pulse { 0%,100%{opacity:1;} 50%{opacity:0.38;} }
        @keyframes shimmer { 0%{ background-position: 200% center; } 100%{ background-position: -200% center; } }
        @keyframes bgShift { 0%{ background-position: 0% 50%; } 100%{ background-position: 100% 50%; } }
        @keyframes breathe { 0%{ opacity: 0.5; transform: scale(0.95) translateZ(0); } 100%{ opacity: 0.9; transform: scale(1.05) translateZ(0); } }
        @keyframes cloudShift { 0%{ transform: translate3d(0,0,0) rotate(0.1deg); } 100%{ transform: translate3d(5px,-5px,0) rotate(1deg); } }
        @keyframes float { 0% { transform: translateY(0px) rotate(0deg); } 100% { transform: translateY(-8px) rotate(4deg); } }
        @keyframes sparkFly {
          0%  { transform:translate(0,0) scale(1) rotate(0deg); opacity:1; }
          100%{ transform:translate(var(--dx),var(--dy)) scale(0) rotate(90deg); opacity:0; }
        }
      `}</style>
      
      <SparkleClick />
      <BgClouds />
      <Floaties />
      <AnimalEasterEggs />

      {/* Side Decorative Plants */}
      <div style={{ position:"absolute", left:-15, bottom:"20%", opacity:0.35, pointerEvents:"none" }}>
        <svg width="120" height="200" viewBox="0 0 100 200" style={{ transform:"rotate(10deg)" }}>
          <path d="M20,200 Q10,150 20,100 Q30,50 20,0" fill="none" stroke="#A8E6CF" strokeWidth="6" />
          {[40, 80, 120, 160].map(y => <ellipse key={y} cx="25" cy={y} rx="20" ry="10" fill="#DCEDC1" style={{ transform:`rotate(${y/4}deg)` }} />)}
        </svg>
      </div>
      <div style={{ position:"absolute", right:-15, top:"15%", opacity:0.35, pointerEvents:"none" }}>
        <svg width="120" height="200" viewBox="0 0 100 200" style={{ transform:"rotate(-10deg) scaleX(-1)" }}>
          <path d="M20,200 Q10,150 20,100 Q30,50 20,0" fill="none" stroke="#A8E6CF" strokeWidth="6" />
          {[30, 70, 110, 150].map(y => <ellipse key={y} cx="25" cy={y} rx="20" ry="10" fill="#DCEDC1" style={{ transform:`rotate(${y/3}deg)` }} />)}
        </svg>
      </div>

      {nexusActionView ? (
        <div style={{ position: "absolute", inset: 0, zIndex: 20 }}>
          <NexusActionOverlay mode={nexusActionView} onClose={() => setNexusActionView(null)} inline={true} />
        </div>
      ) : (
        <>
          <div className="relative z-10 text-center mb-4">
            <div className="relative inline-block">
              <Flower color="#ff9fd0" style={{ position:"absolute", top:"-50%", left:"50%", transform:"translate(-50%, -50%)", opacity:0.1, width:300, height:300, zIndex:-1 }} />
              <HeroTitle />
            </div>
            <p style={{ margin:"6px 0 0 0", fontSize:14, color:"#ff6bb0", letterSpacing:"0.04em", fontWeight:800, textShadow:"0 2px 4px rgba(255,255,255,0.8)" }}>
              Choose a pathway to begin your mission, bestie. 💅✨
            </p>
          </div>

          <div className="relative z-10 w-full mb-2 flex justify-start pl-2">
            <StatusPill />
          </div>
          
          <div className="relative z-10 w-full" style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gridAutoRows:"1fr", gap:14, flex:1 }}>
            <div className="relative flex flex-col">
              <SittingBird color="#ff9fd0" style={{ position:"absolute", top:-35, left:20, zIndex:20, transform:"scaleX(-1)" }} />
              <TruePastelFeatureCard cfg={PASTEL_CARDS[0]} />
            </div>
            <div className="relative flex flex-col">
              <SittingBird color="#c890f8" style={{ position:"absolute", top:-30, left:"40%", zIndex:20 }} />
              <TruePastelFeatureCard onClick={onAddContact} cfg={PASTEL_CARDS[1]} />
            </div>
            <div className="relative flex flex-col">
              <SittingBird color="#90c8f8" style={{ position:"absolute", top:-35, right:40, zIndex:20, transform:"scaleX(-1)" }} />
              <TruePastelFeatureCard onClick={() => navigate("/settings")} cfg={PASTEL_CARDS[2]} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
