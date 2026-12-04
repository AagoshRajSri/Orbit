import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useNexusStore } from "../../../store/useNexusStore";
import { ThemeCardWrapper } from "./WelcomeWrappers";
import Saturn from "../../effects/Saturn";
import NexusActionOverlay from "../../nexus/NexusActionOverlay";

/* ── elegant visual elements ── */
export function GlowCurve() {
  return (
    <svg style={{ position:"absolute",inset:0,width:"100%",height:"100%",pointerEvents:"none",overflow:"visible",zIndex:0, opacity:0.6 }}
      viewBox="0 0 860 480" preserveAspectRatio="none">
      <defs>
        <linearGradient id="curveGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="rgba(176,141,87,0)" />
          <stop offset="50%" stopColor="rgba(176,141,87,0.4)" />
          <stop offset="100%" stopColor="rgba(176,141,87,0)" />
        </linearGradient>
      </defs>
      <path d="M 0 320 C 150 280 300 400 450 320 C 600 240 750 350 900 300"
        fill="none" stroke="url(#curveGrad)" strokeWidth="1.5"
        style={{ animation: "breathe 6s ease-in-out infinite alternate" }} />
    </svg>
  );
}

export function FloatingDust() {
  return (
    <div style={{ position:"absolute", inset:0, pointerEvents:"none", zIndex:1, overflow:"hidden" }}>
      <div className="water-bg w-[800px] h-[800px] -top-40 -left-40 bg-[var(--chat-primary)] opacity-[0.05]" />
      <div className="water-bg w-[600px] h-[600px] bottom-0 -right-20 bg-[var(--color-secondary)] opacity-[0.04]" style={{ animationDelay: '-7s' }} />
      {[...Array(8)].map((_, i) => (
        <div key={i} style={{
          position:"absolute",
          top: Math.random()*100+"%",
          left: Math.random()*100+"%",
          width: 3, height: 3,
          background: "var(--chat-primary)",
          borderRadius: "50%",
          opacity: 0.1,
          animation: `float ${Math.random()*5+5}s linear infinite alternate`,
        }} />
      ))}
    </div>
  );
}

function ElegantActionCard({ title, subtitle, icon, iconBg, badge, onClick }) {
  const [hov, setHov] = useState(false);
  return (
    <div onClick={onClick} onMouseEnter={()=>setHov(true)} onMouseLeave={()=>setHov(false)} className="group" style={{
      background:"rgba(255,255,255,0.65)", backdropFilter:"blur(10px)", border: hov ? `1.5px solid var(--chat-primary)` : `1px solid var(--chat-border)`,
      borderRadius:16, padding:"24px 22px", transition:"all 0.4s cubic-bezier(0.2, 1, 0.3, 1)", cursor:"pointer",
      transform: hov ? "translateY(-6px)" : "none",
      boxShadow: hov ? "0 15px 35px rgba(176,141,87,0.15)" : "0 4px 15px rgba(0,0,0,0.03)",
      position: "relative",
      display: "flex", flexDirection: "column", height: "100%"
    }}>
      <div style={{ position:"absolute", top:-1, right:-1, width:24, height:24, borderBottomLeftRadius:12, background:"var(--color-base-100)", borderLeft:`1px solid var(--chat-border)`, borderBottom:`1px solid var(--chat-border)` }} />

      <div style={{ position:"relative", width:44, height:44, marginBottom:20 }}>
        <div style={{ width:44, height:44, borderRadius:12, background:iconBg, display:"flex", alignItems:"center", justifyContent:"center", boxShadow:"0 4px 12px rgba(0,0,0,0.08)" }}>
          <span style={{ fontSize:22, filter:"drop-shadow(0 2px 4px rgba(0,0,0,0.2))" }}>{icon}</span>
        </div>
        {badge && <div style={{ position:"absolute", top:-6, right:-6, background:"var(--color-accent)", color:"white", fontSize:10, fontWeight:700, width:20, height:20, borderRadius:"50%", display:"flex", alignItems:"center", justifyContent:"center", border:"2.5px solid white" }}>{badge}</div>}
      </div>
      <div className="luxury-text transition-all duration-300 group-hover:tracking-widest" style={{ fontSize:14, fontWeight:900, color:"var(--color-base-content)", letterSpacing:"0.12em", textTransform:"uppercase", marginBottom:10 }}>{title}</div>
      <div style={{ fontSize:15, color:"color-mix(in srgb, var(--color-base-content) 65%, transparent)", lineHeight:1.6, fontFamily:"Georgia, serif", fontStyle:"italic" }}>{subtitle}</div>
    </div>
  );
}

export function BusinessLightDashboard() {
  const navigate = useNavigate();
  const { nexusActionView, setNexusActionView } = useNexusStore();

  return (
    <div style={{
      width:"100%", height:"100%", position:"relative", overflow:"hidden",
      fontFamily:"'Inter', system-ui, sans-serif",
      padding: "36px 40px",
      display:"flex", flexDirection:"column",
      background: "var(--color-base-100)",
      borderRadius: "1.5rem",
      boxShadow: "inset 0 0 100px rgba(176,141,87,0.03)"
    }}>
      <GlowCurve />
      <FloatingDust />

      {nexusActionView ? (
        <div style={{ position: "absolute", inset: 0, zIndex: 20 }}>
          <NexusActionOverlay mode={nexusActionView} onClose={() => setNexusActionView(null)} inline={true} />
        </div>
      ) : (
        <>
          <div style={{ position:"relative", zIndex:2, marginBottom:40, textAlign: "center" }}>
            <div style={{ fontSize:11, fontWeight:800, letterSpacing:"0.4em", color:"var(--chat-primary)", textTransform:"uppercase", marginBottom:20, display:"flex", alignItems:"center", justifyContent: "center", gap:20 }}>
              <div style={{ width:60, height:1, background:"var(--chat-primary)", opacity:0.3 }} />
              <Saturn size={32} tilt={-20} />
              <span>Status: Elegant & Active</span>
              <div style={{ width:60, height:1, background:"var(--chat-primary)", opacity:0.3 }} />
            </div>
            <h1 className="luxury-text" style={{ fontSize:56, fontWeight:700, color:"var(--color-base-content)", letterSpacing:"0.1em", textTransform:"uppercase", marginBottom:12, textShadow: "0 2px 20px rgba(0,0,0,0.04)" }}>Welcome to Orbit</h1>
            <p style={{ fontSize:18, color:"color-mix(in srgb, var(--color-base-content) 65%, transparent)", fontFamily:"Georgia, serif", fontStyle:"italic", opacity:0.85, letterSpacing: "0.02em" }}>An exclusive space for refined conversations.</p>
          </div>

          <div style={{ display:"grid", gridTemplateColumns:"repeat(2, 1fr)", gap:24, position:"relative", zIndex:2, flex:1 }}>
            <ElegantActionCard 
              title="Community Feed" 
              subtitle="Explore discussions, nested threads, and realtime votes." 
              icon="🔥" 
              iconBg="linear-gradient(135deg, #FF6B4A, #E05338)" 
              badge="LIVE" 
              onClick={() => navigate("/feed")}
            />
            <ElegantActionCard 
              title="Priority Alerts" 
              subtitle="Real-time synchronization with your professional orbit" 
              icon="🔔" 
              iconBg="linear-gradient(135deg, #b08d57, #8c7e73)" 
              badge="3" 
              onClick={() => navigate("/settings")}
            />
            <ElegantActionCard 
              title="Atelier" 
              subtitle="Fine-tune your workspace aesthetic and behavior" 
              icon="🔱" 
              iconBg="linear-gradient(135deg, #708264, #4a5e2e)" 
              onClick={() => navigate("/settings")}
            />
          </div>
          
          {/* Elegant corner star */}
          <div style={{ position:"absolute", bottom:30, right:34, fontSize:28, color:"var(--chat-primary)", opacity:0.3, animation:"starPulse 8s infinite", zIndex:1 }} className="font-cinzel">✦</div>
        </>
      )}
    </div>
  );
}
