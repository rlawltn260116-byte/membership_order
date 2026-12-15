import OrderOpsApp from "./order-ops-app";
import FirebaseAuthGate from "./firebase-auth-gate";

export default function Home() {
  return <FirebaseAuthGate><OrderOpsApp /></FirebaseAuthGate>;
}
