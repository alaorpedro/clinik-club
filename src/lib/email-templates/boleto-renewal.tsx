import * as React from 'react'

import {
  Body, Button, Container, Head, Heading, Html, Hr, Img, Link, Preview, Section, Text,
} from '@react-email/components'
import { brand, styles } from './_brand'

interface BoletoRenewalEmailProps {
  siteName: string
  customerName: string | null
  planName: string
  amount: string
  dueDate: string | null
  invoiceUrl: string
  boletoNumber: string | null
}

// Boleto de RENOVAÇÃO da assinatura. O Stripe gera o boleto sozinho a cada ciclo,
// mas não manda pra ninguém — este e-mail é quem leva o boleto até a clínica.
export const BoletoRenewalEmail = ({
  siteName,
  customerName,
  planName,
  amount,
  dueDate,
  invoiceUrl,
  boletoNumber,
}: BoletoRenewalEmailProps) => (
  <Html lang="pt-BR" dir="ltr">
    <Head />
    <Preview>Boleto da renovação do plano {planName} ({amount})</Preview>
    <Body style={styles.main}>
      <Section style={styles.outer}>
        <Container style={styles.container}>
          <Section style={styles.header}>
            <Link href={brand.siteUrl}>
              <Img src={brand.logoUrl} alt={siteName} style={styles.logo} />
            </Link>
          </Section>
          <Section style={styles.body}>
            <Heading style={styles.h1}>Seu boleto de renovação chegou</Heading>
            <Text style={styles.text}>
              {customerName ? <>Olá, <strong>{customerName}</strong>! </> : 'Olá! '}
              A mensalidade do plano <strong>{planName}</strong> do {siteName} renovou.
              O boleto de <strong>{amount}</strong> já está disponível
              {dueDate ? <> e vence em <strong>{dueDate}</strong></> : null}.
            </Text>
            <Button style={styles.button} href={invoiceUrl}>Ver e pagar o boleto</Button>
            {boletoNumber ? (
              <>
                <Text style={{ ...styles.text, margin: '20px 0 6px' }}>
                  Se preferir, copie a linha digitável:
                </Text>
                <Text style={{ ...styles.text, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '13px', wordBreak: 'break-all' }}>
                  {boletoNumber}
                </Text>
              </>
            ) : null}
            <Text style={styles.text}>
              Seus funis seguem funcionando normalmente enquanto o boleto estiver no prazo.
              Depois do pagamento, a compensação leva até 2 dias úteis.
            </Text>
            <Hr style={styles.hr} />
            <Text style={styles.footer}>
              Se você já pagou este boleto, pode ignorar este e-mail.
            </Text>
          </Section>
        </Container>
      </Section>
    </Body>
  </Html>
)

export default BoletoRenewalEmail
