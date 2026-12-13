import { Authenticated } from "convex/react";
import { Cart } from "./Cart";
import { Footer } from "./Footer";
import { Header } from "./Header";
import { Items } from "./Items";

export default function Home() {
  return (
    <div className="container mx-auto px-8 py-12 max-w-screen-lg">
      <Header />
      <div className="flex flex-col sm:flex-row">
        <div className="basis-2/5 mb-6 sm:mb-0 sm:order-2">
          <Authenticated>
            <Cart />
          </Authenticated>
        </div>
        <div className="basis-3/5 sm:order-1">
          <Items />
        </div>
      </div>
      <Footer />
    </div>
  );
}
