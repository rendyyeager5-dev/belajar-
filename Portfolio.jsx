import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Mail, Phone, Instagram } from "lucide-react";
import { motion } from "framer-motion";

export default function Portfolio() {
  return (
    <div className="min-h-screen bg-gray-50 text-gray-800 p-6 md:p-12">
      {/* Header */}
      <motion.header
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        className="max-w-5xl mx-auto mb-16"
      >
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          Rendy Edward Pratama
        </h1>
        <p className="text-lg md:text-xl text-gray-600">
          IT Support • MikroTik & Networking • Administrasi
        </p>
      </motion.header>

      {/* About */}
      <section className="max-w-5xl mx-auto mb-16">
        <Card className="rounded-2xl shadow-sm">
          <CardContent className="p-6">
            <h2 className="text-2xl font-semibold mb-3">Tentang Saya</h2>
            <p className="text-gray-600 leading-relaxed">
              Saya adalah IT Support yang fokus pada pengelolaan jaringan
              (MikroTik & Networking), troubleshooting IT, serta administrasi
              dan pembuatan laporan. Terbiasa bekerja dengan Google Sheets
              dan Excel untuk kebutuhan operasional, pelaporan, dan
              dokumentasi.
            </p>
          </CardContent>
        </Card>
      </section>

      {/* Skills */}
      <section className="max-w-5xl mx-auto mb-16">
        <h2 className="text-2xl font-semibold mb-6">Keahlian</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {[
            "MikroTik & Networking",
            "Troubleshooting IT",
            "Administrasi & Laporan",
          ].map((skill, i) => (
            <Card key={i} className="rounded-2xl shadow-sm">
              <CardContent className="p-4 text-center font-medium">
                {skill}
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      {/* Sertifikasi */}
      <section className="max-w-5xl mx-auto mb-16">
        <h2 className="text-2xl font-semibold mb-6">
          Sertifikasi & Pelatihan
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {[
            {
              title: "MTCNA – MikroTik Certified Network Associate",
              issuer: "MikroTik",
              year: "2024–2027",
              desc: "Pemahaman dasar konfigurasi MikroTik, routing, firewall, dan manajemen jaringan.",
            },
            {
              title: "IT Support Fundamentals",
              issuer: "Pelatihan / Kursus",
              year: "2024–2027",
              desc: "Dasar-dasar troubleshooting hardware, software, dan sistem operasi.",
            },
            {
              title: "Administrasi Perkantoran",
              issuer: "Pelatihan / Kursus",
              year: "2024–2027",
              desc: "Pengelolaan data, laporan, dan dokumentasi menggunakan Google Sheets & Excel.",
            },
          ].map((cert, i) => (
            <Card key={i} className="rounded-2xl shadow-sm">
              <CardContent className="p-6">
                <h3 className="font-semibold text-lg mb-1">{cert.title}</h3>
                <p className="text-sm text-gray-500 mb-2">
                  {cert.issuer} • {cert.year}
                </p>
                <p className="text-gray-600">{cert.desc}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      {/* Projects */}
      <section className="max-w-5xl mx-auto mb-16">
        <h2 className="text-2xl font-semibold mb-6">Proyek</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <Card className="rounded-2xl shadow-sm">
            <CardContent className="p-6">
              <h3 className="font-semibold text-lg mb-2">
                Manajemen Jaringan MikroTik
              </h3>
              <p className="text-gray-600">
                Konfigurasi hotspot, PPPoE, routing, firewall, monitoring
                jaringan, serta setting wireless PTP (Point to Point) dan
                PTMP (Point to Multi Point).
              </p>
            </CardContent>
          </Card>

          <Card className="rounded-2xl shadow-sm">
            <CardContent className="p-6">
              <h3 className="font-semibold text-lg mb-2">
                Administrasi & Laporan
              </h3>
              <p className="text-gray-600">
                Pembuatan dan pengelolaan laporan administrasi menggunakan
                Google Sheets dan Excel.
              </p>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Contact */}
      <section className="max-w-5xl mx-auto">
        <Card className="rounded-2xl shadow-sm">
          <CardContent className="p-6">
            <h2 className="text-2xl font-semibold mb-4">Hubungi Saya</h2>
            <div className="flex flex-col md:flex-row gap-4">
              <Button variant="outline" className="flex gap-2" asChild>
                <a
                  href="https://mail.google.com/mail/?view=cm&fs=1&to=rendyyeager5@gmail.com"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Mail size={18} /> Email
                </a>
              </Button>

              <Button variant="outline" className="flex gap-2" asChild>
                <a
                  href="https://wa.me/6283136653249"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Phone size={18} /> WhatsApp
                </a>
              </Button>

              <Button variant="outline" className="flex gap-2" asChild>
                <a
                  href="https://instagram.com/rendyhabatusauda"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Instagram size={18} /> Instagram
                </a>
              </Button>
            </div>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
